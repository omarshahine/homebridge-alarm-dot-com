import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { AuthStore } from '../../src/api/auth-store.js'
import { InvalidCredentialsError, InvalidOtpError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { UiHandlers } from '../../src/ui/handlers.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'
let storage: string

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'adc-ui-'))
})

function enrollmentRoutes() {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaSms`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    {
      method: 'POST',
      path: `${BASE}/verifyTwoFactorCode`,
      reply: req => JSON.parse(req.body).code === '123456'
        ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } }
        : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } },
    },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/'] } },
  )
  return routes
}

describe('uiHandlers', () => {
  it('reports not signed in, then signed in after enrollment', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch, hostname: 'bridge' })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: false })

    const login = await h.login({ username: 'user@example.com', password: 'pw' })
    expect(login.status).toBe('otp')
    if (login.status !== 'otp') {
      return
    }
    expect(login.methods).toEqual([
      { method: OtpMethod.App, label: 'Authenticator app', needsCode: false },
      { method: OtpMethod.Sms, label: 'Text message to ***-***-1234', needsCode: true },
    ])
    await expect(h.requestCode({ sessionId: login.sessionId, method: OtpMethod.Sms })).resolves.toEqual({ sent: true })
    await expect(h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '000000' })).rejects.toBeInstanceOf(InvalidOtpError)
    const done = await h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '123456' })
    expect(done).toEqual({ status: 'ok', summary: { systemName: 'Home', partitions: 1, sensors: 5 } })

    const stored = await new AuthStore(storage).load('user@example.com')
    expect(stored).toMatchObject({ token: 'NEWTOKEN', deviceName: 'Homebridge (bridge)' })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: true, deviceName: 'Homebridge (bridge)' })
    await expect(h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '123456' })).rejects.toThrow(/expired|unknown/i)
  })

  it('returns ok immediately when the stored token is already trusted', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'TRUSTED', deviceName: 'Homebridge (old)' })
    const fake = createFakeFetch(standardRoutes({ twoFactor: 'trusted' }))
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch })
    const res = await h.login({ username: 'user@example.com', password: 'pw' })
    expect(res).toEqual({ status: 'ok', summary: { systemName: 'Home', partitions: 1, sensors: 5 } })
    expect(fake.calls.find(c => c.method === 'POST')!.headers.get('cookie')).toContain('twoFactorAuthenticationId=TRUSTED')
  })

  it('rethrows credential errors and forgets tokens', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'T' })
    const fake = createFakeFetch(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch })
    await expect(h.login({ username: 'user@example.com', password: 'bad' })).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(h.forget({ username: 'user@example.com' })).resolves.toEqual({ removed: true })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: false })
  })
})
