import { describe, expect, it } from 'vitest'

import {
  AccountLockedError,
  AlarmDotComError,
  errorFromResponse,
  InvalidCredentialsError,
  InvalidOtpError,
  MfaSetupRequiredError,
  NotAuthorizedError,
  OtpRequiredError,
  RateLimitedError,
  safeRequestErrorDetail,
  SessionExpiredError,
  UnexpectedResponseError,
  ValidationError,
} from '../../src/api/errors.js'

describe('errorFromResponse', () => {
  it('maps HTTP 401 and 403 to SessionExpiredError', () => {
    expect(errorFromResponse(401, 'https://x/a', null)).toBeInstanceOf(SessionExpiredError)
    expect(errorFromResponse(403, 'https://x/a', { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] })).toBeInstanceOf(SessionExpiredError)
  })

  it('maps JSON:API error codes even when the HTTP status is 200', () => {
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 409 }] })).toBeInstanceOf(OtpRequiredError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 423 }] })).toBeInstanceOf(NotAuthorizedError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 406 }] })).toBeInstanceOf(NotAuthorizedError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 422, detail: 'The entered verification code is invalid.' }] })).toBeInstanceOf(ValidationError)
    expect(errorFromResponse(429, 'https://x/a', null)).toBeInstanceOf(RateLimitedError)
  })

  it('includes status, url and detail in the message and never says [object Object]', () => {
    const err = errorFromResponse(500, 'https://www.alarm.com/web/api/x', { errors: [{ detail: 'boom' }] })
    expect(err).toBeInstanceOf(AlarmDotComError)
    expect(err.message).toContain('500')
    expect(err.message).toContain('/web/api/x')
    expect(err.message).toContain('boom')
    expect(err.message).not.toContain('[object Object]')
    expect(err.status).toBe(500)
    expect(err.url).toBe('https://www.alarm.com/web/api/x')
  })
})

describe('safeRequestErrorDetail', () => {
  const message = 'Rejected for sample-account at https://example.test/?auth=sample-token'

  it.each([
    [new InvalidCredentialsError(message, { status: 302 }), 'InvalidCredentialsError (HTTP 302)'],
    [new AccountLockedError(message, { status: 302 }), 'AccountLockedError (HTTP 302)'],
    [new MfaSetupRequiredError(message), 'MfaSetupRequiredError'],
    [new OtpRequiredError(message), 'OtpRequiredError'],
    [new RateLimitedError(message, { status: 200 }), 'RateLimitedError'],
    [new NotAuthorizedError(message, { status: 423 }), 'NotAuthorizedError (HTTP 423)'],
    [new ValidationError(message, { status: 200 }), 'ValidationError'],
    [new InvalidOtpError(message), 'InvalidOtpError'],
    [new SessionExpiredError(message, { status: 403 }), 'SessionExpiredError (HTTP 403)'],
    [new SessionExpiredError(message), 'SessionExpiredError'],
    [new UnexpectedResponseError(message), 'UnexpectedResponseError'],
    [new AlarmDotComError(message, { status: 503 }), 'HTTP 503'],
  ])('formats the typed request failure %#', (error, detail) => {
    expect(safeRequestErrorDetail(error)).toBe(detail)
  })

  it('recognizes the timeout reason from the request abort signal', async () => {
    const signal = AbortSignal.timeout(0)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    expect(safeRequestErrorDetail(signal.reason)).toBe('TimeoutError')
    expect(safeRequestErrorDetail(new TypeError(message, { cause: signal.reason }))).toBe('TimeoutError')
  })

  it('recognizes aborts and prefers a more specific nested cause', () => {
    const abort = new DOMException(message, 'AbortError')
    const timeout = new DOMException(message, 'TimeoutError')
    expect(safeRequestErrorDetail(abort)).toBe('AbortError')
    expect(safeRequestErrorDetail(new Error(message, { cause: abort }))).toBe('AbortError')
    expect(safeRequestErrorDetail(new Error(message, {
      cause: Object.assign(abort, { cause: new Error(message, { cause: timeout }) }),
    }))).toBe('TimeoutError')
  })

  it('ignores unknown reasons and stops at cyclic causes', () => {
    const unknown = new TypeError(message, { cause: { code: 'sample-token' } })
    expect(safeRequestErrorDetail(unknown)).toBeUndefined()
    unknown.cause = unknown
    expect(safeRequestErrorDetail(unknown)).toBeUndefined()
  })
})
