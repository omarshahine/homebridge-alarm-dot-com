import type { FetchLike } from './http.js'
import type { Identity, Logger, LoginResult, TwoFactorStatus } from './types.js'

import { EventEmitter } from 'node:events'

import { AccountLockedError, AlarmDotComError, InvalidCredentialsError, InvalidOtpError, MfaSetupRequiredError, OtpRequiredError, UnexpectedResponseError, ValidationError } from './errors.js'
import { HttpSession, TWO_FACTOR_COOKIE } from './http.js'
import { parseLoginForm } from './login-page.js'
import { parseIdentity, parseTwoFactorStatus } from './parsers.js'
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
}
