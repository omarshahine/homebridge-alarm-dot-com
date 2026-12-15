import { describe, expect, it } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { PartitionState, SensorState } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

function makeClient(routes = standardRoutes()) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch })
  return { client, ...fake }
}

describe('discovery', () => {
  it('reads the system and fetches partitions, sensors, and water sensors', async () => {
    const { client, calls } = makeClient()
    const snap = await client.getSnapshot()
    expect(snap.system.name).toBe('Home')
    expect(snap.partitions).toHaveLength(1)
    expect(snap.partitions[0]).toMatchObject({ id: '103238342-1', state: PartitionState.Disarmed })
    expect(snap.sensors.map(s => s.id)).toEqual(['103238342-2', '103238342-3', '103238342-4', '103238342-5', '103238342-9'])
    expect(snap.sensors[4]).toMatchObject({ kind: 'water', state: SensorState.Dry })
    const sensorCall = calls.find(c => c.url.pathname === '/web/api/devices/sensors')!
    expect(sensorCall.url.searchParams.getAll('ids[]')).toEqual(['103238342-2', '103238342-3', '103238342-4', '103238342-5'])
  })

  it('logs in lazily when a discovery call happens first', async () => {
    const { client } = makeClient()
    expect(client.isLoggedIn).toBe(false)
    await client.getSystem()
    expect(client.isLoggedIn).toBe(true)
  })

  it('signals the start of each 50-ID batch and skips empty collections', async () => {
    const routes = standardRoutes()
    const ids = Array.from({ length: 60 }, (_, i) => `103238342-${100 + i}`)
    const system = fixture<{ data: { relationships: Record<string, { data: unknown[] }> } }>('system.json')
    system.data.relationships.sensors.data = ids.map(id => ({ id, type: 'devices/sensor' }))
    system.data.relationships.waterSensors.data = []
    routes[4] = { method: 'GET', path: '/web/api/systems/systems/13276704', reply: { json: system } }
    const order: Array<[string, number]> = []
    routes[6] = {
      method: 'GET',
      path: '/web/api/devices/sensors',
      reply: (req) => {
        const requested = req.url.searchParams.getAll('ids[]')
        order.push(['GET', requested.length])
        return { json: { data: requested.map(id => ({ id, type: 'devices/sensor', attributes: { description: id, deviceType: 1, state: 1 } })) } }
      },
    }
    const { client, calls } = makeClient(routes)
    const snap = await client.getSnapshot((batch) => {
      if (ids.includes(batch[0])) {
        order.push(['start', batch.length])
      }
    })
    expect(order).toEqual([['start', 50], ['GET', 50], ['start', 10], ['GET', 10]])
    expect(snap.sensors).toHaveLength(60)
    const sensorCalls = calls.filter(c => c.url.pathname === '/web/api/devices/sensors')
    expect(sensorCalls.map(c => c.url.searchParams.getAll('ids[]').length)).toEqual([50, 10])
    expect(calls.some(c => c.url.pathname === '/web/api/devices/waterSensors')).toBe(false)
  })

  it('skips a device class the account is not authorized for instead of failing', async () => {
    const routes = standardRoutes()
    routes[7] = { method: 'GET', path: '/web/api/devices/waterSensors', reply: { status: 423, json: { errors: [{ status: '423', code: 423 }] } } }
    const { client } = makeClient(routes)
    const snap = await client.getSnapshot()
    expect(snap.sensors.some(s => s.kind === 'water')).toBe(false)
    expect(snap.sensors).toHaveLength(4)
  })

  it('fetches a single partition and sensor by id', async () => {
    const routes = standardRoutes()
    routes.push(
      { path: '/web/api/devices/partitions/103238342-1', reply: { json: { data: fixture<{ data: unknown[] }>('partitions.json').data[0] } } },
      { path: '/web/api/devices/sensors/103238342-2', reply: { json: { data: fixture<{ data: unknown[] }>('sensors.json').data[0] } } },
    )
    const { client } = makeClient(routes)
    expect((await client.getPartition('103238342-1')).name).toBe('Home')
    expect((await client.getSensor('103238342-2', 'sensor')).name).toBe('Front Door')
  })
})
