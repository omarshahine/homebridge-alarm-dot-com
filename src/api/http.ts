import type { Logger } from './types.js'

import { Cookie, CookieJar } from 'tough-cookie'

import { errorFromResponse, SessionExpiredError, UnexpectedResponseError } from './errors.js'
import { silentLogger } from './types.js'

export const DEFAULT_BASE_URL = 'https://www.alarm.com'
export const TWO_FACTOR_COOKIE = 'twoFactorAuthenticationId'
const AFG_COOKIE = 'afg'
const MAX_REDIRECTS = 5

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface HttpSessionOptions {
  fetch?: FetchLike
  userAgent: string
  logger?: Logger
  baseUrl?: string
  timeoutMs?: number
}

export type AcceptKind = 'jsonapi' | 'json' | 'html'

export interface RequestOptions {
  method?: 'GET' | 'POST'
  accept?: AcceptKind
  json?: unknown
  form?: Record<string, string>
  redirect?: 'follow' | 'manual'
  headers?: Record<string, string>
}

export interface HttpResponse {
  status: number
  url: string
  headers: Headers
  text: string
  body: unknown
}

const ACCEPT_HEADER: Record<AcceptKind, string> = {
  jsonapi: 'application/vnd.api+json',
  json: 'application/json',
  html: 'text/html,application/xhtml+xml,application/xml',
}

export class HttpSession {
  readonly baseUrl: string
  private jar = new CookieJar()
  private readonly fetchImpl: FetchLike
  private readonly userAgent: string
  private readonly logger: Logger
  private readonly timeoutMs: number
  private readonly listeners = new Map<string, Array<(value: string) => void>>()
  private readonly lastSeen = new Map<string, string>()

  constructor(options: HttpSessionOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.userAgent = options.userAgent
    this.logger = options.logger ?? silentLogger
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  get ajaxKey(): string | undefined {
    return this.getCookie(AFG_COOKIE)
  }

  getCookie(name: string): string | undefined {
    return this.jar.getCookiesSync(`${this.baseUrl}/web/system/home`).find(c => c.key === name)?.value
  }

  setCookie(name: string, value: string): void {
    const cookie = new Cookie({ key: name, value, domain: new URL(this.baseUrl).hostname, path: '/' })
    this.jar.setCookieSync(cookie, this.baseUrl)
    this.lastSeen.set(name, value)
  }

  /** Drop all session cookies but keep the trusted-device token. */
  reset(): void {
    const token = this.getCookie(TWO_FACTOR_COOKIE)
    this.jar = new CookieJar()
    this.lastSeen.clear()
    if (token) {
      this.setCookie(TWO_FACTOR_COOKIE, token)
    }
  }

  onCookieChange(name: string, listener: (value: string) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
  }

  async request(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const method = options.method ?? 'GET'
    let url = path.startsWith('http') ? path : `${this.baseUrl}${path}`
    let currentMethod = method
    let body = this.encodeBody(options)

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers = this.buildHeaders(url, currentMethod, options, body)
      const response = await this.fetchImpl(url, {
        method: currentMethod,
        headers,
        body: currentMethod === 'GET' ? undefined : body?.payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      this.storeCookies(response, url)
      this.logger.debug(`${currentMethod} ${new URL(url).pathname.replace(/\d+-\d+/g, '<device>')} -> ${response.status}`)

      const isRedirect = response.status >= 300 && response.status < 400 && response.headers.has('location')
      if (isRedirect && (options.redirect ?? 'follow') === 'follow') {
        const location = new URL(response.headers.get('location')!, url).toString()
        if (url.includes('/web/api/') && /\/login/i.test(new URL(location).pathname)) {
          throw new SessionExpiredError(`Alarm.com redirected an API call to the login page`, { status: response.status, url })
        }
        url = location
        if (response.status === 303 || currentMethod === 'POST') {
          currentMethod = 'GET'
          body = undefined
        }
        continue
      }

      const text = response.status === 204 || isRedirect ? '' : await response.text()
      const parsed = parseJson(response.headers.get('content-type'), text)
      const failed = response.status >= 400 || hasErrors(parsed)
      if (failed) {
        throw errorFromResponse(response.status, url, parsed)
      }
      return { status: response.status, url, headers: response.headers, text, body: parsed }
    }
    throw new UnexpectedResponseError(`Too many redirects starting at ${path}`, { url })
  }

  private encodeBody(options: RequestOptions): { payload: string, contentType: string } | undefined {
    if (options.form) {
      return { payload: new URLSearchParams(options.form).toString(), contentType: 'application/x-www-form-urlencoded; charset=UTF-8' }
    }
    if (options.json !== undefined) {
      return { payload: JSON.stringify(options.json), contentType: 'application/json; charset=UTF-8' }
    }
    return undefined
  }

  private buildHeaders(url: string, method: string, options: RequestOptions, body?: { contentType: string }): Record<string, string> {
    const headers: Record<string, string> = {
      'Accept': ACCEPT_HEADER[options.accept ?? 'jsonapi'],
      'User-Agent': this.userAgent,
      'Connection': 'keep-alive',
      ...options.headers,
    }
    const cookie = this.jar.getCookieStringSync(url)
    if (cookie) {
      headers.Cookie = cookie
    }
    if (url.includes('/web/api/') || url.includes('/web/KeepAlive')) {
      headers.Referer = `${this.baseUrl}/web/system/home`
      const key = this.ajaxKey
      if (key) {
        headers.AjaxRequestUniqueKey = key
      }
    }
    if (body && method === 'POST') {
      headers['Content-Type'] = body.contentType
    }
    return headers
  }

  private storeCookies(response: Response, url: string): void {
    const raw = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    for (const header of raw) {
      const cookie = Cookie.parse(header)
      if (!cookie) {
        continue
      }
      try {
        this.jar.setCookieSync(cookie, url, { ignoreError: true })
      } catch {
        continue
      }
      const listeners = this.listeners.get(cookie.key)
      if (listeners && this.lastSeen.get(cookie.key) !== cookie.value) {
        this.lastSeen.set(cookie.key, cookie.value)
        for (const listener of listeners) {
          listener(cookie.value)
        }
      }
    }
  }
}

function parseJson(contentType: string | null, text: string): unknown {
  if (!text || !contentType || !/json/i.test(contentType)) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function hasErrors(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return false
  }
  const errors = (body as { errors?: unknown }).errors
  return Array.isArray(errors) && errors.length > 0
}
