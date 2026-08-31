import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { AuthStore } from '../src/api/auth-store.js'
import { EXIT, runCli } from '../src/cli.js'
import { createFakeFetch } from './helpers/fake-fetch.js'
import { fixture } from './helpers/fixtures.js'
import { standardRoutes } from './helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'
let storage: string

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'adc-cli-'))
})

function scriptedIo(answers: Record<string, string>) {
  const out: string[] = []
  const err: string[] = []
  const pick = (question: string) => {
    const key = Object.keys(answers).find(k => question.toLowerCase().includes(k))
    if (!key) {
      throw new Error(`no scripted answer for prompt: ${question}`)
    }
    return answers[key]
  }
  return {
    io: { prompt: async (q: string) => pick(q), promptHidden: async (q: string) => pick(q), out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    out,
    err,
  }
}

function enrollmentRoutes() {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/verifyTwoFactorCode`, reply: req => JSON.parse(req.body).code === '123456' ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } } },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/'] } },
  )
  return routes
}

describe('cli', () => {
  it('prints usage for unknown commands', async () => {
    const { io, err } = scriptedIo({})
    expect(await runCli(['bogus'], { io, defaultStoragePath: storage })).toBe(EXIT.USAGE)
    expect(err.join('\n')).toMatch(/usage/i)
  })

  it('enrols with an authenticator app and writes auth.json', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const { io, out } = scriptedIo({ password: 'pw', code: '123456' })
    const code = await runCli(['login', '--username', 'user@example.com', '--method', 'app', '--storage-path', storage], { io, fetch: fake.fetch, hostname: 'bridge' })
    expect(code).toBe(EXIT.OK)
    expect(out.join('\n')).toMatch(/Home.*1 partition.*5 sensor/s)
    expect(await new AuthStore(storage).load('user@example.com')).toMatchObject({ token: 'NEWTOKEN', deviceName: 'Homebridge (bridge)' })
  })

  it('honours --device-name when enrolling', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const { io } = scriptedIo({ password: 'pw', code: '123456' })
    const code = await runCli(['login', '--username', 'user@example.com', '--method', 'app', '--storage-path', storage, '--device-name', 'My Bridge'], { io, fetch: fake.fetch, hostname: 'bridge' })
    expect(code).toBe(EXIT.OK)
    expect(await new AuthStore(storage).load('user@example.com')).toMatchObject({ token: 'NEWTOKEN', deviceName: 'My Bridge' })
  })

  it('prompts for username, password, and method when not given', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const { io } = scriptedIo({ username: 'user@example.com', password: 'pw', choose: '1', code: '123456' })
    expect(await runCli(['login', '--storage-path', storage], { io, fetch: fake.fetch })).toBe(EXIT.OK)
  })

  it('maps errors to exit codes', async () => {
    const bad = createFakeFetch(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: bad.fetch })).toBe(EXIT.CREDENTIALS)

    const setup = createFakeFetch(standardRoutes({ twoFactor: 'setup' }))
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: setup.fetch })).toBe(EXIT.MFA_SETUP)

    const wrongCode = createFakeFetch(enrollmentRoutes())
    expect(await runCli(['login', '--username', 'u', '--method', 'app', '--storage-path', storage], { ...scriptedIo({ password: 'x', code: '000000' }), fetch: wrongCode.fetch })).toBe(EXIT.INVALID_CODE)

    const offline = createFakeFetch([])
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: offline.fetch })).toBe(EXIT.NETWORK)
  })

  it('logout removes the stored token', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'T' })
    const { io, out } = scriptedIo({})
    expect(await runCli(['logout', '--username', 'user@example.com', '--storage-path', storage], { io, defaultStoragePath: storage })).toBe(EXIT.OK)
    expect(out.join('\n')).toMatch(/removed/i)
    expect(await new AuthStore(storage).load('user@example.com')).toBeUndefined()
  })
})
