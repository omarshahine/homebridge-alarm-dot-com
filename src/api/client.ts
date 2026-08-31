import type { FetchLike } from './http.js'
import type { Identity, Logger, LoginResult, TwoFactorStatus } from './types.js'

import { EventEmitter } from 'node:events'

import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError } from './errors.js'
import { HttpSession, TWO_FACTOR_COOKIE } from './http.js'
import { parseLoginForm } from './login-page.js'
import { parseIdentity, parseTwoFactorStatus } from './parsers.js'
import { silentLogger } from './types.js'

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
}
