import type { JsonApiError, OtpMethod } from './types.js'

export interface ErrorContext {
  status?: number
  url?: string
  code?: number
  detail?: string
}

export class AlarmDotComError extends Error {
  readonly status?: number
  readonly url?: string
  readonly code?: number
  readonly detail?: string

  constructor(message: string, context: ErrorContext = {}) {
    super(message)
    this.name = new.target.name
    this.status = context.status
    this.url = context.url
    this.code = context.code
    this.detail = context.detail
  }
}

export class InvalidCredentialsError extends AlarmDotComError {}
export class AccountLockedError extends AlarmDotComError {}
export class MfaSetupRequiredError extends AlarmDotComError {}
export class InvalidOtpError extends AlarmDotComError {}
export class SessionExpiredError extends AlarmDotComError {}
export class NotAuthorizedError extends AlarmDotComError {}
export class RateLimitedError extends AlarmDotComError {}
export class ValidationError extends AlarmDotComError {}
export class UnexpectedResponseError extends AlarmDotComError {}

export class UnconfirmedCommandError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
    this.name = 'UnconfirmedCommandError'
  }
}

export class OtpRequiredError extends AlarmDotComError {
  readonly methods: OtpMethod[]
  readonly maskedEmail?: string
  readonly maskedPhone?: string

  constructor(
    message: string,
    options: { methods?: OtpMethod[], maskedEmail?: string, maskedPhone?: string } & ErrorContext = {},
  ) {
    super(message, options)
    this.methods = options.methods ?? []
    this.maskedEmail = options.maskedEmail
    this.maskedPhone = options.maskedPhone
  }
}

function firstError(body: unknown): JsonApiError | undefined {
  if (!body || typeof body !== 'object') {
    return undefined
  }
  const errors = (body as { errors?: unknown }).errors
  if (!Array.isArray(errors) || errors.length === 0) {
    return undefined
  }
  const first = errors[0]
  return first && typeof first === 'object' ? first as JsonApiError : undefined
}

function describe(status: number, url: string, detail?: string): string {
  const path = (() => {
    try {
      return new URL(url).pathname
    } catch {
      return url
    }
  })()
  return `Alarm.com responded ${status} for ${path}${detail ? `: ${detail}` : ''}`
}

export function errorFromResponse(status: number, url: string, body: unknown): AlarmDotComError {
  const first = firstError(body)
  const code = first?.code ?? (first?.status ? Number(first.status) : undefined) ?? status
  const detail = first?.detail ?? first?.title
  const context: ErrorContext = { status, url, code, detail }
  const message = describe(status, url, detail)

  switch (code) {
    case 401:
    case 403:
      return new SessionExpiredError(message, context)
    case 406:
    case 423:
      return new NotAuthorizedError(message, context)
    case 409:
      return new OtpRequiredError(message, context)
    case 422:
      return new ValidationError(message, context)
    case 429:
      return new RateLimitedError(message, context)
    default:
      return new AlarmDotComError(message, context)
  }
}

const SAFE_NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
])

export function safeHttpStatus(status: unknown): number | undefined {
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
    return status
  }
}

export function safeNetworkErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return
  }
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && SAFE_NETWORK_CODES.has(code)) {
    return code
  }
}

const REQUEST_ERROR_LABELS = new Map([
  [InvalidCredentialsError.prototype, 'InvalidCredentialsError'],
  [AccountLockedError.prototype, 'AccountLockedError'],
  [MfaSetupRequiredError.prototype, 'MfaSetupRequiredError'],
  [InvalidOtpError.prototype, 'InvalidOtpError'],
  [OtpRequiredError.prototype, 'OtpRequiredError'],
  [SessionExpiredError.prototype, 'SessionExpiredError'],
  [NotAuthorizedError.prototype, 'NotAuthorizedError'],
  [RateLimitedError.prototype, 'RateLimitedError'],
  [ValidationError.prototype, 'ValidationError'],
  [UnexpectedResponseError.prototype, 'UnexpectedResponseError'],
])

export function safeRequestErrorDetail(error: unknown): string | undefined {
  const visited = new Set<object>()
  let aborted = false
  try {
    while (error && typeof error === 'object' && !visited.has(error)) {
      visited.add(error)
      if (error instanceof AlarmDotComError) {
        const label = REQUEST_ERROR_LABELS.get(Object.getPrototypeOf(error))
        const status = safeHttpStatus(error.status)
        const http = status !== undefined && status >= 300 ? `HTTP ${status}` : undefined
        if (label && http) {
          return `${label} (${http})`
        }
        return label ?? http ?? 'AlarmDotComError'
      }
      if (error instanceof Error) {
        if (error.name === 'TimeoutError') {
          return 'TimeoutError'
        }
        aborted ||= error.name === 'AbortError'
      }
      const code = safeNetworkErrorCode(error)
      if (code) {
        return code
      }
      // AbortError can wrap a more specific timeout or network failure.
      error = (error as { cause?: unknown }).cause
    }
  } catch {}
  return aborted ? 'AbortError' : undefined
}
