import type { FetchLike } from './http.js'
import type { ArmMode, ArmOptions, DeviceSnapshot, Identity, JsonApiResource, Logger, LoginResult, Partition, Sensor, SensorKind, SystemInfo, TwoFactorStatus } from './types.js'

import { EventEmitter } from 'node:events'

import { buildArmBody, DISARM_BODY } from './arming.js'
import { AccountLockedError, AlarmDotComError, InvalidCredentialsError, InvalidOtpError, MfaSetupRequiredError, NotAuthorizedError, OtpRequiredError, SessionExpiredError, UnconfirmedCommandError, UnexpectedResponseError, ValidationError } from './errors.js'
import { HttpSession, TWO_FACTOR_COOKIE } from './http.js'
import { parseLoginForm } from './login-page.js'
import { parseIdentity, parsePartition, parseSensor, parseSystem, parseTwoFactorStatus, resourcesOf } from './parsers.js'
import { OtpMethod, silentLogger } from './types.js'

export interface ClientOptions {
  username: string
  password: string
  twoFactorToken?: string
  fetch?: FetchLike
  logger?: Logger
  userAgent?: string
  baseUrl?: string
  onTwoFactorTokenChange?: (token: string) => void
}

export const LOGIN_PAGE_PATH = '/login'
export const LOGIN_POST_PATH = '/web/Default.aspx'
export const IDENTITIES_PATH = '/web/api/identities'
export const SYSTEMS_PATH = '/web/api/systems/systems'
export const DEVICES_PATH = '/web/api/devices'
export const WEBSOCKET_TOKEN_PATH = '/web/api/websockets/token'
export const BATCH_SIZE = 50
export const KEEP_ALIVE_INTERVAL_MS = 60_000

export function twoFactorPath(identityId: string): string {
  return `/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/${identityId}`
}

export class AlarmDotComClient extends EventEmitter {
  readonly http: HttpSession
  identity?: Identity
  twoFactor?: TwoFactorStatus
  protected readonly logger: Logger
  protected readonly options: ClientOptions
  private loggedIn = false
  private loginInFlight?: Promise<LoginResult>
  private keepAliveTimer?: NodeJS.Timeout
  private reloadTimer?: NodeJS.Timeout
  private partitionReadCount = 0

  constructor(options: ClientOptions) {
    super()
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.http = new HttpSession({
      fetch: options.fetch,
      userAgent: options.userAgent ?? 'homebridge-alarm-dot-com',
      logger: this.logger,
      baseUrl: options.baseUrl,
    })
    if (options.twoFactorToken) {
      this.http.setCookie(TWO_FACTOR_COOKIE, options.twoFactorToken)
    }
    this.http.onCookieChange(TWO_FACTOR_COOKIE, (token) => {
      this.logger.debug('Alarm.com issued a new trusted-device token')
      options.onTwoFactorTokenChange?.(token)
    })
  }

  get isLoggedIn(): boolean {
    return this.loggedIn
  }

  /**
   * Full login: scrape form, post credentials, load identity, check two-factor state.
   * Throws InvalidCredentialsError, AccountLockedError, MfaSetupRequiredError, OtpRequiredError.
   */
  async login(): Promise<LoginResult> {
    this.loggedIn = false
    this.http.reset()

    const page = await this.http.request(LOGIN_PAGE_PATH, { accept: 'html', redirect: 'follow' })
    const form = parseLoginForm(page.text)

    const post = await this.http.request(LOGIN_POST_PATH, {
      method: 'POST',
      accept: 'html',
      redirect: 'manual',
      form: {
        __EVENTTARGET: '',
        __EVENTARGUMENT: '',
        __VIEWSTATEENCRYPTED: '',
        __VIEWSTATE: form.viewState,
        __VIEWSTATEGENERATOR: form.viewStateGenerator,
        __EVENTVALIDATION: form.eventValidation,
        __PREVIOUSPAGE: form.previousPage,
        IsFromNewSite: '1',
        ctl00$ContentPlaceHolder1$loginform$txtUserName: this.options.username,
        txtPassword: this.options.password,
      },
    })
    const location = post.headers.get('location') ?? ''
    if (/m=login_fail/i.test(location)) {
      throw new InvalidCredentialsError('Alarm.com rejected the username or password', { status: post.status, url: post.url })
    }
    if (/m=LockedOut/i.test(location)) {
      throw new AccountLockedError('Alarm.com has temporarily locked this account after too many failed logins', { status: post.status, url: post.url })
    }

    const identities = await this.http.request(IDENTITIES_PATH)
    this.identity = parseIdentity(identities.body)

    const twoFactorDoc = await this.http.request(twoFactorPath(this.identity.identityId))
    this.twoFactor = parseTwoFactorStatus(twoFactorDoc.body)

    if (this.twoFactor.showSuggestedSetup) {
      throw new MfaSetupRequiredError('Alarm.com requires two-factor authentication to be enabled on this account before it can be used')
    }
    if (this.twoFactor.enabledMethods.length > 0 && !this.twoFactor.isCurrentDeviceTrusted) {
      throw new OtpRequiredError('Alarm.com requires a one-time verification code for this device', {
        methods: this.twoFactor.enabledMethods,
        maskedEmail: this.twoFactor.maskedEmail,
        maskedPhone: this.twoFactor.maskedPhone,
      })
    }

    this.loggedIn = true
    this.logger.info(`Signed in to Alarm.com as ${this.options.username}`)
    return { identity: this.identity, twoFactor: this.twoFactor }
  }

  private requireIdentity(): Identity {
    if (!this.identity) {
      throw new AlarmDotComError('Not signed in: call login() first')
    }
    return this.identity
  }

  /** Ask Alarm.com to send a code. No-op for authenticator apps. */
  async requestOtp(method: OtpMethod): Promise<void> {
    const identity = this.requireIdentity()
    const suffix = method === OtpMethod.Sms
      ? 'sendTwoFactorAuthenticationCodeViaSms'
      : method === OtpMethod.Email ? 'sendTwoFactorAuthenticationCodeViaEmail' : undefined
    if (!suffix) {
      return
    }
    await this.http.request(`${twoFactorPath(identity.identityId)}/${suffix}`, { method: 'POST', accept: 'json', json: {} })
  }

  async verifyOtp(code: string, method: OtpMethod): Promise<void> {
    const identity = this.requireIdentity()
    try {
      await this.http.request(`${twoFactorPath(identity.identityId)}/verifyTwoFactorCode`, {
        method: 'POST',
        accept: 'json',
        json: { code, typeOf2FA: method },
      })
    } catch (error) {
      if (error instanceof ValidationError) {
        throw new InvalidOtpError('Alarm.com did not accept that verification code', { status: error.status, url: error.url, detail: error.detail })
      }
      throw error
    }
  }

  /** Register this client as a trusted device. Returns the persistent token. */
  async trustDevice(deviceName: string): Promise<string> {
    const identity = this.requireIdentity()
    await this.http.request(`${twoFactorPath(identity.identityId)}/trustTwoFactorDevice`, {
      method: 'POST',
      accept: 'json',
      json: { deviceName },
    })
    const token = this.http.getCookie(TWO_FACTOR_COOKIE)
    if (!token) {
      throw new UnexpectedResponseError('Alarm.com accepted the device but did not return a trusted-device token')
    }
    await this.completeLoginAfterOtp()
    return token
  }

  /** Re-check two-factor status after enrollment and mark the session usable. */
  async completeLoginAfterOtp(): Promise<LoginResult> {
    const identity = this.requireIdentity()
    const doc = await this.http.request(twoFactorPath(identity.identityId))
    this.twoFactor = parseTwoFactorStatus(doc.body)
    this.loggedIn = true
    return { identity, twoFactor: this.twoFactor }
  }

  /** Log in if there is no usable session. Concurrent callers share one login. */
  async ensureLoggedIn(): Promise<void> {
    if (this.loggedIn) {
      return
    }
    await this.relogin()
  }

  private relogin(): Promise<LoginResult> {
    if (!this.loginInFlight) {
      this.loginInFlight = this.login().finally(() => {
        this.loginInFlight = undefined
      })
    }
    return this.loginInFlight
  }

  /**
   * Run an authenticated call. If Alarm.com says the session is gone (401/403),
   * sign in again exactly once and retry the call once.
   */
  async withSession<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureLoggedIn()
    try {
      return await fn()
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error
      }
      this.logger.warn('Alarm.com session expired; signing in again')
      this.loggedIn = false
      await this.relogin()
      this.emit('sessionRenewed')
      return await fn()
    }
  }

  startSessionUpkeep(): void {
    this.stopSessionUpkeep()
    const reloadEveryMs = this.identity?.inactivityWarningTimeoutMs ?? 780_000
    this.keepAliveTimer = setInterval(() => {
      void this.keepAlive()
    }, KEEP_ALIVE_INTERVAL_MS)
    this.reloadTimer = setInterval(() => {
      void this.reloadContext()
    }, reloadEveryMs)
    this.keepAliveTimer.unref()
    this.reloadTimer.unref()
  }

  stopSessionUpkeep(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
    }
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer)
    }
    this.keepAliveTimer = undefined
    this.reloadTimer = undefined
  }

  async keepAlive(): Promise<void> {
    if (!this.loggedIn || !this.identity) {
      return
    }
    const path = `${this.identity.keepAliveUrl}?timestamp=${Math.floor(Date.now() / 1000)}`
    try {
      await this.withSession(() => this.http.request(path, { accept: 'json' }))
    } catch (error) {
      this.logger.warn(`Alarm.com keep-alive failed: ${describeError(error)}`)
      this.emit('upkeepError', error)
    }
  }

  async reloadContext(): Promise<void> {
    if (!this.loggedIn || !this.identity) {
      return
    }
    const path = `${IDENTITIES_PATH}/${this.identity.identityId}/reloadContext`
    try {
      await this.withSession(() => this.http.request(path, {
        method: 'POST',
        json: { included: [], meta: { transformer_version: '1.1' } },
      }))
      this.emit('contextReloaded')
    } catch (error) {
      this.logger.warn(`Alarm.com session refresh failed: ${describeError(error)}`)
      this.emit('upkeepError', error)
    }
  }

  async getSystem(): Promise<SystemInfo> {
    const res = await this.withSession(() => this.http.request(`${SYSTEMS_PATH}/${this.requireIdentity().systemId}`))
    return parseSystem(res.body)
  }

  /** onReadStart runs with the requested IDs immediately before each device batch GET. */
  async getSnapshot(onReadStart?: (ids: readonly string[]) => void): Promise<DeviceSnapshot> {
    const system = await this.getSystem()
    const partitionReads = new Map<string, number>()
    const onPartitionReadStart = (ids: readonly string[]) => {
      const order = ++this.partitionReadCount
      ids.forEach(id => partitionReads.set(id, order))
      onReadStart?.(ids)
    }
    const [partitionResources, sensorResources, waterResources] = await Promise.all([
      this.fetchCollection('partitions', system.partitionIds, onPartitionReadStart),
      this.fetchCollection('sensors', system.sensorIds, onReadStart),
      this.fetchCollection('waterSensors', system.waterSensorIds, onReadStart),
    ])
    return {
      system,
      partitions: partitionResources.map(r => ({ ...parsePartition(r), readOrder: partitionReads.get(r.id) })),
      sensors: [
        ...sensorResources.map(r => parseSensor(r, 'sensor')),
        ...waterResources.map(r => parseSensor(r, 'water')),
      ],
    }
  }

  async getPartition(id: string, onReadStart?: () => void): Promise<Partition> {
    let readOrder: number | undefined
    const res = await this.readDevices(`partitions/${id}`, () => {
      readOrder = ++this.partitionReadCount
      onReadStart?.()
    })
    const [resource] = resourcesOf(res.body)
    return { ...parsePartition(resource), readOrder }
  }

  async getSensor(id: string, kind: SensorKind, onReadStart?: () => void): Promise<Sensor> {
    const collection = kind === 'water' ? 'waterSensors' : 'sensors'
    const res = await this.readDevices(`${collection}/${id}`, onReadStart)
    const [resource] = resourcesOf(res.body)
    return parseSensor(resource, kind)
  }

  /** Read sensors in batches. Never signs in: an expired session is an error for the caller. */
  async getSensors(ids: string[], onReadStart?: (ids: readonly string[]) => void): Promise<Sensor[]> {
    const resources = await this.fetchCollection('sensors', ids, onReadStart, false)
    return resources.map(r => parseSensor(r, 'sensor'))
  }

  private readDevices(path: string, onReadStart?: () => void, signInOnExpiry = true) {
    const read = () => {
      onReadStart?.()
      return this.http.request(`${DEVICES_PATH}/${path}`)
    }
    return signInOnExpiry ? this.withSession(read) : read()
  }

  private async fetchCollection(collection: string, ids: string[], onReadStart?: (ids: readonly string[]) => void, signInOnExpiry = true): Promise<JsonApiResource[]> {
    const resources: JsonApiResource[] = []
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const chunk = ids.slice(i, i + BATCH_SIZE)
      const query = chunk.map(id => `ids[]=${encodeURIComponent(id)}`).join('&')
      try {
        const res = await this.readDevices(`${collection}?${query}`, () => onReadStart?.(chunk), signInOnExpiry)
        resources.push(...resourcesOf(res.body))
      } catch (error) {
        if (error instanceof NotAuthorizedError) {
          this.logger.warn(`Alarm.com denied access to ${collection} for this login; skipping that device type`)
          return []
        }
        throw error
      }
    }
    return resources
  }

  async arm(partition: Partition, mode: ArmMode, options: ArmOptions = {}): Promise<void> {
    const { body, dropped } = buildArmBody(partition, mode, options)
    if (dropped.length > 0) {
      this.logger.debug(`Partition "${partition.name}" does not support ${dropped.join(', ')} for ${mode}; arming without them`)
    }
    const action = mode === 'away' ? 'armAway' : 'armStay'
    const path = `${DEVICES_PATH}/partitions/${partition.id}/${action}`
    try {
      await this.sendPartitionCommand(path, body)
    } catch (error) {
      if (error instanceof ValidationError && body.forceBypass) {
        this.logger.debug(`Alarm.com rejected forceBypass for "${partition.name}" (nothing to bypass); retrying without it`)
        await this.sendPartitionCommand(path, { ...body, forceBypass: false })
        return
      }
      throw error
    }
    this.logger.info(`Sent ${action}${mode === 'night' ? ' (night)' : ''} to "${partition.name}"`)
  }

  async disarm(partitionId: string): Promise<void> {
    await this.sendPartitionCommand(`${DEVICES_PATH}/partitions/${partitionId}/disarm`, DISARM_BODY)
    this.logger.info(`Sent disarm to partition ${partitionId}`)
  }

  private async sendPartitionCommand(path: string, body: unknown): Promise<void> {
    await this.withSession(async () => {
      try {
        await this.http.request(path, { method: 'POST', json: body })
      } catch (error) {
        // Fetch reports network and response-stream errors as TypeError.
        if (error instanceof TypeError) {
          throw new UnconfirmedCommandError(error)
        }
        throw error
      }
    })
  }

  /** Fetch a one-shot websocket token and build the connection URL. */
  async getWebSocketUrl(): Promise<string> {
    const res = await this.withSession(() => this.http.request(WEBSOCKET_TOKEN_PATH, { accept: 'json' }))
    const body = res.body as { value?: string, metaData?: { endpoint?: string } } | null
    const token = body?.value
    const endpoint = body?.metaData?.endpoint
    if (!token || !endpoint) {
      throw new UnexpectedResponseError('Alarm.com websocket token response was missing the token or endpoint', { url: res.url })
    }
    // The token is base64 and Alarm.com's socket server compares it raw:
    // percent-encoding the + / = characters gets the handshake rejected.
    return `${endpoint.replace(/\/+$/, '')}/?auth=${token}`
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}
