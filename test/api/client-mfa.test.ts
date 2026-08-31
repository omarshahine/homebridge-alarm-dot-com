import { describe, expect, it } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { AlarmDotComError, InvalidOtpError, OtpRequiredError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'

function mfaRoutes(opts: { validCode?: string } = {}) {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaSms`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaEmail`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    {
      method: 'POST',
      path: `${BASE}/verifyTwoFactorCode`,
      reply: (req) => {
        const body = JSON.parse(req.body) as { code: string }
        return body.code === (opts.validCode ?? '123456')
          ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } }
          : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } }
      },
    },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/; expires=Fri, 31 Dec 2099 00:00:00 GMT'] } },
  )
  return routes
}

async function untrustedClient(routes = mfaRoutes()) {
  const fake = createFakeFetch(routes)
  const seen: string[] = []
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch, onTwoFactorTokenChange: t => seen.push(t) })
  await expect(client.login()).rejects.toBeInstanceOf(OtpRequiredError)
  return { client, seen, ...fake }
}

describe('mfa enrollment', () => {
  it('requests a code via SMS or email and is a no-op for app', async () => {
    const { client, calls } = await untrustedClient()
    await client.requestOtp(OtpMethod.Sms)
    await client.requestOtp(OtpMethod.Email)
    await client.requestOtp(OtpMethod.App)
    const posts = calls.filter(c => c.method === 'POST' && c.url.pathname.startsWith(BASE)).map(c => c.url.pathname.slice(BASE.length))
    expect(posts).toEqual(['/sendTwoFactorAuthenticationCodeViaSms', '/sendTwoFactorAuthenticationCodeViaEmail'])
    expect(calls.at(-1)!.headers.get('accept')).toBe('application/json')
  })

  it('verifies a code with the method type and rejects wrong codes', async () => {
    const { client, calls } = await untrustedClient()
    await expect(client.verifyOtp('000000', OtpMethod.App)).rejects.toBeInstanceOf(InvalidOtpError)
    await client.verifyOtp('123456', OtpMethod.App)
    const verify = calls.filter(c => c.url.pathname.endsWith('/verifyTwoFactorCode'))
    expect(JSON.parse(verify[1].body)).toEqual({ code: '123456', typeOf2FA: 1 })
  })

  it('trusts the device, returns the token, notifies the listener, and completes login', async () => {
    const { client, seen, calls } = await untrustedClient()
    await client.verifyOtp('123456', OtpMethod.App)
    const token = await client.trustDevice('Homebridge (test)')
    expect(token).toBe('NEWTOKEN')
    expect(seen).toEqual(['NEWTOKEN'])
    const trust = calls.find(c => c.url.pathname.endsWith('/trustTwoFactorDevice'))!
    expect(JSON.parse(trust.body)).toEqual({ deviceName: 'Homebridge (test)' })
    expect(client.isLoggedIn).toBe(true)
  })

  it('refuses enrollment calls before login has produced an identity', async () => {
    const fake = createFakeFetch([])
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    await expect(client.requestOtp(OtpMethod.Sms)).rejects.toBeInstanceOf(AlarmDotComError)
  })
})
