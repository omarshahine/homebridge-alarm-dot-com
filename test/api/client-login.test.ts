import { describe, expect, it } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

function makeClient(routes = standardRoutes(), extra: Partial<ConstructorParameters<typeof AlarmDotComClient>[0]> = {}) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch, ...extra })
  return { client, ...fake }
}

describe('alarmDotComClient.login', () => {
  it('scrapes the form, posts credentials, and loads identity and two-factor status', async () => {
    const { client, calls } = makeClient()
    const result = await client.login()
    expect(result.identity.identityId).toBe('15672471')
    expect(result.identity.systemId).toBe('13276704')
    expect(result.twoFactor.isCurrentDeviceTrusted).toBe(true)
    expect(client.isLoggedIn).toBe(true)

    const post = calls.find(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)!
    const form = new URLSearchParams(post.body)
    expect(form.get('__VIEWSTATE')).toBe('/wEPDwUKMTIzNDU2Nzg5MGRk')
    expect(form.get('__VIEWSTATEGENERATOR')).toBe('CA0B0334')
    expect(form.get('__EVENTVALIDATION')).toBe('/wEdAAXvalidation')
    expect(form.get('__PREVIOUSPAGE')).toBe('prev-page-token')
    expect(form.get('IsFromNewSite')).toBe('1')
    expect(form.get('ctl00$ContentPlaceHolder1$loginform$txtUserName')).toBe('user@example.com')
    expect(form.get('txtPassword')).toBe('pw')
    expect(form.get('__EVENTTARGET')).toBe('')

    const identities = calls.find(c => c.url.pathname === '/web/api/identities')!
    expect(identities.headers.get('ajaxrequestuniquekey')).toBe('AFGKEY')
  })

  it('sends the stored two-factor token as a cookie on the credential post', async () => {
    const { client, calls } = makeClient(standardRoutes(), { twoFactorToken: 'TRUSTED123' })
    await client.login()
    const post = calls.find(c => c.method === 'POST')!
    expect(post.headers.get('cookie')).toContain('twoFactorAuthenticationId=TRUSTED123')
  })

  it('throws InvalidCredentialsError on the login_fail redirect and never retries', async () => {
    const { client, calls } = makeClient(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    await expect(client.login()).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
    expect(client.isLoggedIn).toBe(false)
  })

  it('throws AccountLockedError on the LockedOut redirect', async () => {
    const { client } = makeClient(standardRoutes({ loginRedirect: '/web/Default.aspx?m=LockedOut' }))
    await expect(client.login()).rejects.toBeInstanceOf(AccountLockedError)
  })

  it('throws OtpRequiredError with enabled methods when the device is not trusted', async () => {
    const { client } = makeClient(standardRoutes({ twoFactor: 'untrusted' }))
    const err = await client.login().catch(e => e)
    expect(err).toBeInstanceOf(OtpRequiredError)
    expect((err as OtpRequiredError).methods).toEqual([OtpMethod.App, OtpMethod.Sms])
    expect((err as OtpRequiredError).maskedPhone).toBe('***-***-1234')
    expect(client.identity?.identityId).toBe('15672471')
    expect(client.isLoggedIn).toBe(false)
  })

  it('throws MfaSetupRequiredError when Alarm.com is nagging to enable 2FA', async () => {
    const { client } = makeClient(standardRoutes({ twoFactor: 'setup' }))
    await expect(client.login()).rejects.toBeInstanceOf(MfaSetupRequiredError)
  })

  it('reports rotated two-factor tokens through onTwoFactorTokenChange', async () => {
    const seen: string[] = []
    const routes = standardRoutes({ sessionCookies: ['afg=AFGKEY; path=/', 'twoFactorAuthenticationId=ROTATED; path=/'] })
    const { client } = makeClient(routes, { twoFactorToken: 'OLD', onTwoFactorTokenChange: t => seen.push(t) })
    await client.login()
    expect(seen).toEqual(['ROTATED'])
  })
})
