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
  it.each(['arm', 'disarm', 'night'])('sends %s once on timeout without reconciliation reads', async (command) => {
    let posts = 0
    let reads = 0
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/${command === 'disarm' ? 'disarm' : command === 'night' ? 'armStay' : 'armAway'}`,
      reply: () => {
        posts++
        throw new DOMException('timeout', 'TimeoutError')
      },
    }, {
      method: 'GET',
      path: P,
      reply: () => {
        reads++
        throw new Error('unexpected reconciliation read')
      },
    }])
    await expect(command === 'disarm' ? client.disarm(partition.id) : client.arm(partition, command === 'night' ? 'night' : 'away')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(posts).toBe(1)
    expect(reads).toBe(0)
  })

  it('does not read a baseline before sending the first command', async () => {
    let reads = 0
    const { client, partition } = await loggedIn([
      { method: 'GET', path: P, reply: () => {
        reads++
        throw new DOMException('timeout', 'TimeoutError')
      } },
      { method: 'POST', path: `${P}/armAway`, reply: { json: { data: null } } },
    ])
    await client.arm(partition, 'away')
    expect(reads).toBe(0)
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
})
