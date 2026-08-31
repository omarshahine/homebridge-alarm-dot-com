import type { FakeRoute } from './fake-fetch.js'

import { fixture } from './fixtures.js'

export const LOGIN_PATH = '/web/Default.aspx'
export const TWO_FACTOR_PATH = /^\/web\/api\/engines\/twoFactorAuthentication\/twoFactorAuthentications\/15672471$/

export interface StandardRouteOptions {
  twoFactor: 'trusted' | 'untrusted' | 'setup'
  loginRedirect: string
  sessionCookies: string[]
}

export function standardRoutes(overrides: Partial<StandardRouteOptions> = {}): FakeRoute[] {
  const opts: StandardRouteOptions = {
    twoFactor: 'trusted',
    loginRedirect: '/web/system/home',
    sessionCookies: ['afg=AFGKEY; path=/', 'ASP.NET_SessionId=sess1; path=/; HttpOnly'],
    ...overrides,
  }
  const twoFactorFixture = {
    trusted: 'twofactor-trusted.json',
    untrusted: 'twofactor-untrusted.json',
    setup: 'twofactor-setup-required.json',
  }[opts.twoFactor]

  return [
    { method: 'GET', path: '/login', reply: { text: fixture<string>('login.html'), headers: { 'content-type': 'text/html' }, setCookie: ['ASP.NET_SessionId=pre; path=/'] } },
    { method: 'POST', path: LOGIN_PATH, reply: { status: 302, headers: { location: opts.loginRedirect }, setCookie: opts.sessionCookies } },
    { method: 'GET', path: '/web/api/identities', reply: { json: fixture('identities.json') } },
    { method: 'GET', path: TWO_FACTOR_PATH, reply: { json: fixture(twoFactorFixture) } },
    { method: 'GET', path: '/web/api/systems/systems/13276704', reply: { json: fixture('system.json') } },
    { method: 'GET', path: '/web/api/devices/partitions', reply: { json: fixture('partitions.json') } },
    { method: 'GET', path: '/web/api/devices/sensors', reply: { json: fixture('sensors.json') } },
    { method: 'GET', path: '/web/api/devices/waterSensors', reply: { json: fixture('water-sensors.json') } },
  ]
}
