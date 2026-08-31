import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { InvalidCredentialsError } from '../../src/api/errors.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function makeClient(routes = standardRoutes()) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch })
  return { client, ...fake }
}

describe('session upkeep', () => {
  it('shares one in-flight login between concurrent callers', async () => {
    const { client, calls } = makeClient()
    await Promise.all([client.ensureLoggedIn(), client.ensureLoggedIn(), client.ensureLoggedIn()])
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(1)
  })

  it('re-logs in once and retries the request after a 403', async () => {
    let forbiddenOnce = true
    const routes = standardRoutes()
    routes.push({
      path: '/web/api/thing',
      reply: () => {
        if (forbiddenOnce) {
          forbiddenOnce = false
          return { status: 403, json: { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] } }
        }
        return { json: { data: { id: '1', type: 'x', attributes: {} } } }
      },
    })
    const { client, calls } = makeClient(routes)
    const renewed = vi.fn()
    client.on('sessionRenewed', renewed)
    await client.login()
    const res = await client.withSession(() => client.http.request('/web/api/thing'))
    expect(res.status).toBe(200)
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(2)
    expect(renewed).toHaveBeenCalledTimes(1)
  })

  it('does not retry when the re-login itself fails with bad credentials', async () => {
    const routes = standardRoutes()
    let posts = 0
    routes[1] = {
      method: 'POST',
      path: LOGIN_PATH,
      reply: () => {
        posts++
        return posts === 1
          ? { status: 302, headers: { location: '/web/system/home' }, setCookie: ['afg=AFGKEY; path=/'] }
          : { status: 302, headers: { location: '/web/Default.aspx?m=login_fail' } }
      },
    }
    routes.push({ path: '/web/api/thing', reply: { status: 401 } })
    const { client } = makeClient(routes)
    await client.login()
    await expect(client.withSession(() => client.http.request('/web/api/thing'))).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(posts).toBe(2)
  })

  it('pings keep-alive every 60s and reloads context at the inactivity warning interval', async () => {
    const routes = standardRoutes()
    routes.push(
      { path: '/web/KeepAlive.aspx', reply: { text: 'OK', headers: { 'content-type': 'text/plain' } } },
      { method: 'POST', path: '/web/api/identities/15672471/reloadContext', reply: { json: { data: null } } },
    )
    const { client, calls } = makeClient(routes)
    const reloaded = vi.fn()
    client.on('contextReloaded', reloaded)
    await client.login()
    client.startSessionUpkeep()
    await vi.advanceTimersByTimeAsync(60_000)
    const keep = calls.filter(c => c.url.pathname === '/web/KeepAlive.aspx')
    expect(keep).toHaveLength(1)
    expect(keep[0].url.searchParams.get('timestamp')).toMatch(/^\d+$/)
    expect(keep[0].headers.get('ajaxrequestuniquekey')).toBe('AFGKEY')
    await vi.advanceTimersByTimeAsync(780_000 - 60_000)
    expect(calls.filter(c => c.url.pathname.endsWith('/reloadContext'))).toHaveLength(1)
    expect(JSON.parse(calls.find(c => c.url.pathname.endsWith('/reloadContext'))!.body)).toEqual({ included: [], meta: { transformer_version: '1.1' } })
    expect(reloaded).toHaveBeenCalledTimes(1)
    client.stopSessionUpkeep()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(calls.filter(c => c.url.pathname === '/web/KeepAlive.aspx')).toHaveLength(13)
  })

  it('re-logs in when keep-alive returns 403 and emits upkeepError on other failures', async () => {
    const routes = standardRoutes()
    let keepAliveStatus = 403
    routes.push({
      path: '/web/KeepAlive.aspx',
      reply: () => {
        const status = keepAliveStatus
        if (status === 403) {
          keepAliveStatus = 200
        }
        return { status, text: status === 200 ? 'OK' : '' }
      },
    })
    const { client, calls } = makeClient(routes)
    const errors = vi.fn()
    client.on('upkeepError', errors)
    await client.login()
    await client.keepAlive()
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(2)
    expect(errors).not.toHaveBeenCalled()
    keepAliveStatus = 500
    await client.keepAlive()
    expect(errors).toHaveBeenCalledTimes(1)
  })
})
