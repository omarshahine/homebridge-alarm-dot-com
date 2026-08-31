import { describe, expect, it } from 'vitest'

import { NotAuthorizedError, OtpRequiredError, SessionExpiredError } from '../../src/api/errors.js'
import { HttpSession } from '../../src/api/http.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'

function session(routes: Parameters<typeof createFakeFetch>[0]) {
  const fake = createFakeFetch(routes)
  const http = new HttpSession({ fetch: fake.fetch, userAgent: 'test/1.0', timeoutMs: 1000 })
  return { http, ...fake }
}

describe('httpSession', () => {
  it('sends JSON:API headers, user agent, and referer on /web/api calls', async () => {
    const { http, calls } = session([{ path: '/web/api/identities', reply: { json: { data: [] } } }])
    const res = await http.request('/web/api/identities', { accept: 'jsonapi' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ data: [] })
    const req = calls[0]
    expect(req.headers.get('accept')).toBe('application/vnd.api+json')
    expect(req.headers.get('user-agent')).toBe('test/1.0')
    expect(req.headers.get('referer')).toBe('https://www.alarm.com/web/system/home')
    expect(req.headers.has('ajaxrequestuniquekey')).toBe(false)
  })

  it('stores cookies and sends afg as AjaxRequestUniqueKey on later calls', async () => {
    const { http, calls } = session([
      { path: '/a', reply: { text: 'ok', setCookie: ['afg=KEY123; path=/', 'ASP.NET_SessionId=s1; path=/; HttpOnly'] } },
      { path: '/web/api/b', reply: { json: { data: null } } },
    ])
    await http.request('/a', { accept: 'html' })
    expect(http.ajaxKey).toBe('KEY123')
    await http.request('/web/api/b')
    const cookie = calls[1].headers.get('cookie') ?? ''
    expect(cookie).toContain('afg=KEY123')
    expect(cookie).toContain('ASP.NET_SessionId=s1')
    expect(calls[1].headers.get('ajaxrequestuniquekey')).toBe('KEY123')
  })

  it('retrieves cookies set without explicit Path (default-path algorithm)', async () => {
    const { http, calls } = session([
      { path: '/web/Default.aspx', reply: { text: '', setCookie: ['afg=DEEPKEY'] } },
      { path: '/web/api/check', reply: { json: { data: null } } },
    ])
    await http.request('/web/Default.aspx', { accept: 'html', redirect: 'manual' })
    expect(http.ajaxKey).toBe('DEEPKEY')
    await http.request('/web/api/check')
    expect(calls[1].headers.get('ajaxrequestuniquekey')).toBe('DEEPKEY')
  })

  it('notifies listeners when a watched cookie changes value', async () => {
    const seen: string[] = []
    const { http } = session([
      { path: '/one', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T1; path=/'] } },
      { path: '/two', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T1; path=/'] } },
      { path: '/three', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T2; path=/'] } },
    ])
    http.onCookieChange('twoFactorAuthenticationId', v => seen.push(v))
    await http.request('/one', { accept: 'html' })
    await http.request('/two', { accept: 'html' })
    await http.request('/three', { accept: 'html' })
    expect(seen).toEqual(['T1', 'T2'])
  })

  it('setCookie and reset keep the two-factor token but drop session cookies', async () => {
    const { http, calls } = session([
      { path: '/a', reply: { text: '', setCookie: ['ASP.NET_SessionId=s1; path=/'] } },
      { path: '/b', reply: { text: '' } },
    ])
    http.setCookie('twoFactorAuthenticationId', 'TOK')
    await http.request('/a', { accept: 'html' })
    http.reset()
    await http.request('/b', { accept: 'html' })
    const cookie = calls[1].headers.get('cookie') ?? ''
    expect(cookie).toContain('twoFactorAuthenticationId=TOK')
    expect(cookie).not.toContain('ASP.NET_SessionId')
  })

  it('encodes form bodies and JSON bodies', async () => {
    const { http, calls } = session([
      { method: 'POST', path: '/form', reply: { text: '' } },
      { method: 'POST', path: '/json', reply: { json: {} } },
    ])
    await http.request('/form', { method: 'POST', form: { 'a b': '1&2', 'ctl00$x': 'y' }, accept: 'html' })
    expect(calls[0].headers.get('content-type')).toBe('application/x-www-form-urlencoded; charset=UTF-8')
    expect(calls[0].body).toBe('a+b=1%262&ctl00%24x=y')
    await http.request('/json', { method: 'POST', json: { code: '123' } })
    expect(calls[1].headers.get('content-type')).toBe('application/json; charset=UTF-8')
    expect(calls[1].body).toBe('{"code":"123"}')
  })

  it('follows redirects itself so cookies on intermediate hops are kept', async () => {
    const { http, calls } = session([
      { path: '/login', reply: { status: 302, headers: { location: '/login.aspx' }, setCookie: ['hop=1; path=/'] } },
      { path: '/login.aspx', reply: { text: '<html/>', headers: { 'content-type': 'text/html' } } },
    ])
    const res = await http.request('/login', { accept: 'html', redirect: 'follow' })
    expect(res.status).toBe(200)
    expect(res.url).toBe('https://www.alarm.com/login.aspx')
    expect(calls[1].headers.get('cookie')).toContain('hop=1')
  })

  it('returns the 302 untouched in manual redirect mode', async () => {
    const { http } = session([
      { method: 'POST', path: '/web/Default.aspx', reply: { status: 302, headers: { location: '/web/Default.aspx?m=login_fail' } } },
    ])
    const res = await http.request('/web/Default.aspx', { method: 'POST', form: {}, redirect: 'manual', accept: 'html' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/web/Default.aspx?m=login_fail')
  })

  it('maps HTTP errors and JSON:API error bodies to typed errors', async () => {
    const { http } = session([
      { path: '/web/api/forbidden', reply: { status: 403, json: { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] } } },
      { path: '/web/api/otp', reply: { status: 200, json: { errors: [{ code: 409 }] } } },
      { path: '/web/api/locked', reply: { status: 423, json: { errors: [{ code: 423 }] } } },
      { path: '/web/api/emptyErrors', reply: { json: { value: 1, errors: [] } } },
    ])
    await expect(http.request('/web/api/forbidden')).rejects.toBeInstanceOf(SessionExpiredError)
    await expect(http.request('/web/api/otp')).rejects.toBeInstanceOf(OtpRequiredError)
    await expect(http.request('/web/api/locked')).rejects.toBeInstanceOf(NotAuthorizedError)
    await expect(http.request('/web/api/emptyErrors', { accept: 'json' })).resolves.toMatchObject({ body: { value: 1 } })
  })

  it('treats an API redirect to the login page as an expired session', async () => {
    const { http } = session([
      { path: '/web/api/expired', reply: { status: 302, headers: { location: '/login?ReturnUrl=%2fweb%2fapi%2fexpired' } } },
    ])
    await expect(http.request('/web/api/expired')).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('never logs cookie or ajax key values at debug', async () => {
    const lines: string[] = []
    const fake = createFakeFetch([{ path: '/web/api/x', reply: { json: { data: null }, setCookie: ['afg=SECRETKEY; path=/'] } }])
    const http = new HttpSession({
      fetch: fake.fetch,
      userAgent: 'test',
      logger: { debug: m => lines.push(m), info: () => {}, warn: () => {}, error: () => {} },
    })
    await http.request('/web/api/x')
    await http.request('/web/api/x')
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain('SECRETKEY')
  })
})
