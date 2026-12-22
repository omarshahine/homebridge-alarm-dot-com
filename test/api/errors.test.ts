import { describe, expect, it } from 'vitest'

import {
  AlarmDotComError,
  errorFromResponse,
  NotAuthorizedError,
  OtpRequiredError,
  RateLimitedError,
  safeRequestErrorDetail,
  SessionExpiredError,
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
  it('uses validated HTTP status or a known error class without exposing its message', () => {
    const message = 'Rejected for sample-account at https://example.test/?auth=sample-token'
    expect(safeRequestErrorDetail(new SessionExpiredError(message, { status: 403 }))).toBe('HTTP 403')
    expect(safeRequestErrorDetail(new SessionExpiredError(message))).toBe('SessionExpiredError')
    expect(safeRequestErrorDetail(new TypeError(message, { cause: { code: 'sample-token' } }))).toBeUndefined()
  })
})
