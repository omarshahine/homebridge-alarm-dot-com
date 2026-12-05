import { describe, expect, it } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { ValidationError } from '../../src/api/errors.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { standardRoutes } from '../helpers/routes.js'

const P = '/web/api/devices/partitions/103238342-1'

async function loggedIn(extraRoutes: Parameters<typeof createFakeFetch>[0]) {
  const fake = createFakeFetch([...standardRoutes(), ...extraRoutes])
  const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
  const snap = await client.getSnapshot()
  return { client, partition: snap.partitions[0], ...fake }
}

describe('partition commands', () => {
  it('posts armStay with validated options', async () => {
    const { client, partition, calls } = await loggedIn([{ method: 'POST', path: `${P}/armStay`, reply: { json: { data: null } } }])
    await client.arm(partition, 'stay', { silentArming: true, noEntryDelay: true })
    const post = calls.find(c => c.url.pathname === `${P}/armStay`)!
    expect(JSON.parse(post.body)).toEqual({ statePollOnly: false, forceBypass: false, noEntryDelay: true, silentArming: true, nightArming: false, selectiveBypass: false, forceArm: false })
    expect(post.headers.get('accept')).toBe('application/vnd.api+json')
  })

  it('posts armAway for away and armStay with nightArming for night', async () => {
    const { client, partition, calls } = await loggedIn([
      { method: 'POST', path: `${P}/armAway`, reply: { json: { data: null } } },
      { method: 'POST', path: `${P}/armStay`, reply: { json: { data: null } } },
    ])
    await client.arm(partition, 'away')
    await client.arm(partition, 'night')
    expect(calls.some(c => c.url.pathname === `${P}/armAway`)).toBe(true)
    const night = calls.find(c => c.url.pathname === `${P}/armStay`)!
    expect(JSON.parse(night.body)).toMatchObject({ nightArming: true })
  })

  it('retries once without forceBypass on a 422', async () => {
    const bodies: string[] = []
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/armAway`,
      reply: (req) => {
        bodies.push(req.body)
        return JSON.parse(req.body).forceBypass
          ? { status: 422, json: { errors: [{ code: 422, detail: 'Nothing to bypass' }] } }
          : { json: { data: null } }
      },
    }])
    await client.arm(partition, 'away', { forceBypass: true })
    expect(bodies.map(b => JSON.parse(b).forceBypass)).toEqual([true, false])
  })

  it('propagates a 422 that is unrelated to forceBypass', async () => {
    const { client, partition } = await loggedIn([{ method: 'POST', path: `${P}/armAway`, reply: { status: 422, json: { errors: [{ code: 422 }] } } }])
    await expect(client.arm(partition, 'away')).rejects.toBeInstanceOf(ValidationError)
  })

  it('posts disarm with the all-false body', async () => {
    const { client, calls } = await loggedIn([{ method: 'POST', path: `${P}/disarm`, reply: { json: { data: null } } }])
    await client.disarm('103238342-1')
    expect(JSON.parse(calls.find(c => c.url.pathname === `${P}/disarm`)!.body)).toMatchObject({ statePollOnly: false, forceBypass: false })
  })
  it.each(['arm', 'disarm'])('retries %s once after an HTTP timeout', async (command) => {
    let attempts = 0
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/${command === 'arm' ? 'armAway' : 'disarm'}`,
      reply: () => {
        if (++attempts === 1) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        }
        return { json: { data: null } }
      },
    }])
    await (command === 'arm' ? client.arm(partition, 'away') : client.disarm(partition.id))
    expect(attempts).toBe(2)
  })

  it('stops after the second timeout', async () => {
    let attempts = 0
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/armAway`,
      reply: () => {
        attempts++
        throw new DOMException('timeout', 'TimeoutError')
      },
    }])
    await expect(client.arm(partition, 'away')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(attempts).toBe(2)
  })

  it('does not retry an unrelated network error', async () => {
    let attempts = 0
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/armAway`,
      reply: () => {
        attempts++
        throw new TypeError('fetch failed')
      },
    }])
    await expect(client.arm(partition, 'away')).rejects.toThrow('fetch failed')
    expect(attempts).toBe(1)
  })

  it('renews an expired session after a timeout retry without resetting the timeout budget', async () => {
    let attempts = 0
    const { client, partition, calls } = await loggedIn([{
      method: 'POST',
      path: `${P}/armAway`,
      reply: () => {
        attempts++
        if (attempts === 1 || attempts === 3) {
          throw new DOMException('timeout', 'TimeoutError')
        }
        return { status: 401 }
      },
    }])
    await expect(client.arm(partition, 'away')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(attempts).toBe(3)
    expect(calls.filter(c => c.url.pathname === '/web/Default.aspx')).toHaveLength(2)
  })
})
