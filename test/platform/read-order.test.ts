import type { FakeReply, FakeRoute } from '../helpers/fake-fetch.js'

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BATCH_SIZE } from '../../src/api/client.js'
import { PartitionState } from '../../src/api/types.js'
import { HAP_SECURITY } from '../../src/platform/mapping.js'
import { PartitionAccessory } from '../../src/platform/partition.js'
import { AlarmDotComPlatform } from '../../src/platform/platform.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fakeHomebridge } from '../helpers/fake-homebridge.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { fixture } from '../helpers/fixtures.js'
import { hap, value } from '../helpers/hap.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

const { SecuritySystemCurrentState, SecuritySystemTargetState, StatusFault } = hap.Characteristic
const PARTITIONS_PATH = '/web/api/devices/partitions'

let storage: string
let platform: AlarmDotComPlatform | undefined

beforeEach(async () => {
  vi.useFakeTimers()
  FakeSocket.reset()
  storage = await mkdtemp(join(tmpdir(), 'adc-read-order-'))
})
afterEach(async () => {
  platform?.shutdown()
  platform = undefined
  vi.useRealTimers()
  await rm(storage, { recursive: true, force: true })
})

function partitionResource(attributes: Record<string, unknown>) {
  const [resource] = fixture<{ data: Array<{ id: string, attributes: Record<string, unknown> }> }>('partitions.json').data
  return { ...resource, attributes: { ...resource.attributes, ...attributes } }
}

const listReply = (state: PartitionState, extra: Record<string, unknown> = {}): FakeReply => ({ json: { data: [partitionResource({ state, desiredState: state, ...extra })] } })
const singleReply = (state: PartitionState): FakeReply => ({ json: { data: partitionResource({ state, desiredState: state }) } })

/** Hold the next request of a route. `started` settles when the request is sent. */
function hold(route: FakeRoute) {
  const response = Promise.withResolvers<FakeReply>()
  const started = Promise.withResolvers<void>()
  const previous = route.reply
  route.reply = () => {
    route.reply = previous
    started.resolve()
    return response.promise
  }
  return { started: started.promise, release: response.resolve }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

function setup(initial: PartitionState) {
  const { id } = partitionResource({})
  const routes = standardRoutes()
  const list = routes.find(r => r.path === PARTITIONS_PATH)!
  list.reply = listReply(initial)
  const single: FakeRoute = { method: 'GET', path: `${PARTITIONS_PATH}/${id}`, reply: singleReply(initial) }
  const command: FakeRoute = {
    method: 'POST',
    path: new RegExp(`^${PARTITIONS_PATH}/${id}/(armStay|armAway|disarm)$`),
    reply: () => {
      throw new TypeError('fetch failed')
    },
  }
  routes.push(single, command, { path: '/web/api/websockets/token', reply: { json: { value: 'TOK', metaData: { endpoint: 'wss://socket.example' } } } })
  const fake = createFakeFetch(routes)
  const hb = fakeHomebridge(storage)
  platform = new AlarmDotComPlatform(hb.log, { platform: 'AlarmDotCom', username: 'user@example.com', password: 'pw' } as any, hb.api, { fetch: fake.fetch, WebSocketImpl: FakeSocket as any })
  return { platform, id, list, single, ...hb, ...fake }
}

async function boot(initial: PartitionState) {
  const env = setup(initial)
  await env.platform.start()
  await settle()
  const handler = env.platform.handlers.get(env.id) as PartitionAccessory
  expect(handler).toBeInstanceOf(PartitionAccessory)
  const service = env.registered.find(a => a.context.id === env.id)!.getService(hap.Service.SecuritySystem)!
  const socket = FakeSocket.instances[0]
  socket.serverOpen()
  const [unitId, deviceId] = env.id.split('-').map(Number)
  const send = (eventType: number) => socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: eventType, EventValue: 0 })
  const shown = () => ({ current: value(service, SecuritySystemCurrentState), target: value(service, SecuritySystemTargetState) })
  return { ...env, handler, service, send, shown }
}

const both = (state: number) => ({ current: state, target: state })

describe('overlapping partition reads', () => {
  it.each([
    { name: 'arm', from: PartitionState.Disarmed, to: PartitionState.ArmedAway, target: HAP_SECURITY.AWAY_ARM },
    { name: 'disarm', from: PartitionState.ArmedAway, to: PartitionState.Disarmed, target: HAP_SECURITY.DISARMED },
  ])('keeps a recovered $name when an older full refresh answers late', async ({ from, to, target }) => {
    const { platform, list, single, handler, shown, calls } = await boot(from)
    const slow = hold(list)
    const refresh = platform.reconcile()
    await slow.started

    single.reply = singleReply(to)
    await handler.setTargetState(target)
    await vi.waitFor(() => expect(shown()).toEqual(both(target)))
    await settle()

    slow.release(listReply(from))
    await refresh
    expect(shown()).toEqual(both(target))
    expect(calls.filter(c => c.url.pathname.startsWith(`${PARTITIONS_PATH}/`))).toHaveLength(1)

    // A refresh that starts later is newer and must still apply.
    list.reply = listReply(from)
    await platform.reconcile()
    expect(shown().current).not.toBe(target)
  })

  it('ignores a recovery read that answers after a newer full refresh', async () => {
    const { platform, list, single, handler, service, shown } = await boot(PartitionState.Disarmed)
    const slow = hold(single)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await settle()
    await slow.started

    list.reply = listReply(PartitionState.ArmedAway)
    await platform.reconcile()
    expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM))
    slow.release(singleReply(PartitionState.Disarmed))
    await settle()
    expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM))
    expect(value(service, StatusFault)).toBe(0)
  })

  it('applies two overlapping full refreshes in start order, with all fields', async () => {
    const { platform, list, service, shown } = await boot(PartitionState.Disarmed)
    const slow = hold(list)
    const older = platform.reconcile()
    await slow.started
    list.reply = listReply(PartitionState.ArmedStay, { isMalfunctioning: true })
    await platform.reconcile()
    slow.release(listReply(PartitionState.Disarmed))
    await older
    expect(shown()).toEqual(both(HAP_SECURITY.STAY_ARM))
    expect(value(service, StatusFault)).toBe(1)
  })

  it('applies an older read when the later read failed', async () => {
    const { platform, list, single, handler, shown } = await boot(PartitionState.Disarmed)
    const slow = hold(list)
    const refresh = platform.reconcile()
    await slow.started
    single.reply = { status: 500, text: '' }
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await settle()
    slow.release(listReply(PartitionState.ArmedAway))
    await refresh
    expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM))
  })

  it('protects only the alarm when an alarm event arrives during a read', async () => {
    const { platform, list, send, handler, shown } = await boot(PartitionState.Disarmed)
    const slow = hold(list)
    const refresh = platform.reconcile()
    await slow.started
    send(1)
    slow.release(listReply(PartitionState.ArmedAway))
    await refresh
    expect(shown()).toEqual({ current: HAP_SECURITY.ALARM_TRIGGERED, target: HAP_SECURITY.AWAY_ARM })
    expect(handler.partition.state).toBe(PartitionState.ArmedAway)
  })

  it('keeps a live arm event over a read that started before it', async () => {
    const { platform, list, send, shown } = await boot(PartitionState.Disarmed)
    const slow = hold(list)
    const refresh = platform.reconcile()
    await slow.started
    send(10)
    slow.release(listReply(PartitionState.Disarmed))
    await refresh
    expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM))
  })

  it('orders the reads of a partition by its own batch of a full refresh', async () => {
    const { platform, id: inSecondBatch, list, routes, registered } = setup(PartitionState.Disarmed)
    const [unitId] = inSecondBatch.split('-')
    const fillers = Array.from({ length: BATCH_SIZE }, (_, i) => `${unitId}-${1000 + i}`)
    const inFirstBatch = fillers[0]
    const panel = new Map([...fillers, inSecondBatch].map(id => [id, PartitionState.Disarmed]))
    const resource = (id: string, state = panel.get(id)!) => ({ ...partitionResource({ description: `Area ${id}`, state, desiredState: state }), id })

    const system = fixture<{ data: { relationships: { partitions: { data: unknown[] } } } }>('system.json')
    system.data.relationships.partitions.data = [...panel.keys()].map(id => ({ id, type: 'devices/partition' }))
    routes.find(r => r.path === '/web/api/systems/systems/13276704')!.reply = { json: system }
    const batches: string[][] = []
    list.reply = ({ url }) => {
      const ids = url.searchParams.getAll('ids[]')
      batches.push(ids)
      return { json: { data: ids.map(id => resource(id)) } }
    }
    const lostResponse = () => {
      throw new TypeError('fetch failed')
    }
    routes.unshift(
      { method: 'POST', path: /\/armAway$/, reply: lostResponse },
      { method: 'GET', path: /\/partitions\/[\d-]+$/, reply: ({ url }) => ({ json: { data: resource(url.pathname.split('/').pop()!) } }) },
    )
    await platform.start()
    expect(batches.map(ids => ids.length)).toEqual([BATCH_SIZE, 1])
    expect(batches[0]).toContain(inFirstBatch)
    expect(batches[1]).toEqual([inSecondBatch])
    const current = (id: string) => value(registered.find(a => a.context.id === id)!.getService(hap.Service.SecuritySystem)!, SecuritySystemCurrentState)

    const firstBatch = hold(list)
    const refresh = platform.reconcile()
    await firstBatch.started
    for (const id of [inFirstBatch, inSecondBatch]) {
      panel.set(id, PartitionState.ArmedAway)
      await (platform.handlers.get(id) as PartitionAccessory).setTargetState(HAP_SECURITY.AWAY_ARM)
      await vi.waitFor(() => expect(current(id)).toBe(HAP_SECURITY.AWAY_ARM))
    }
    // Someone disarms at the panel before the second batch starts.
    panel.set(inSecondBatch, PartitionState.Disarmed)
    firstBatch.release({ json: { data: fillers.map(id => resource(id, PartitionState.Disarmed)) } })
    await refresh

    expect(batches).toHaveLength(3)
    expect(current(inFirstBatch)).toBe(HAP_SECURITY.AWAY_ARM)
    expect(current(inSecondBatch)).toBe(HAP_SECURITY.DISARMED)
  })

  describe('when a read is repeated after a new sign-in', () => {
    const expired: FakeReply = { status: 403, json: { errors: [{ status: '403', code: 403 }] } }
    const signIns = (calls: Array<{ method: string, url: URL }>) => calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH).length

    it('counts a full refresh from its repeated request', async () => {
      const { platform, list, single, handler, shown, calls } = await boot(PartitionState.Disarmed)
      const slow = hold(list)
      const refresh = platform.reconcile()
      await slow.started
      single.reply = singleReply(PartitionState.ArmedAway)
      await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
      await vi.waitFor(() => expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM)))

      list.reply = listReply(PartitionState.Disarmed)
      slow.release(expired)
      await refresh
      expect(signIns(calls)).toBe(2)
      expect(shown()).toEqual(both(HAP_SECURITY.DISARMED))
    })

    it('counts a single-partition read from its repeated request', async () => {
      const { platform, list, single, handler, shown, calls } = await boot(PartitionState.Disarmed)
      const slow = hold(single)
      await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
      await settle()
      await slow.started
      list.reply = listReply(PartitionState.ArmedAway)
      await platform.reconcile()
      expect(shown()).toEqual(both(HAP_SECURITY.AWAY_ARM))

      single.reply = singleReply(PartitionState.Disarmed)
      slow.release(expired)
      await vi.waitFor(() => expect(shown()).toEqual(both(HAP_SECURITY.DISARMED)))
      expect(signIns(calls)).toBe(2)
    })
  })

  // Both reads start before the accessory exists. The read that started later must win.
  describe.each([
    { arrival: 'in start order', olderFirst: true },
    { arrival: 'in reverse order', olderFirst: false },
  ])('of a new partition, with responses $arrival', ({ olderFirst }) => {
    it.each([
      { name: 'an arm', older: listReply(PartitionState.Disarmed), later: listReply(PartitionState.ArmedAway), current: HAP_SECURITY.AWAY_ARM, target: HAP_SECURITY.AWAY_ARM },
      { name: 'a disarm', older: listReply(PartitionState.ArmedAway), later: listReply(PartitionState.Disarmed), current: HAP_SECURITY.DISARMED, target: HAP_SECURITY.DISARMED },
      { name: 'a new alarm', older: listReply(PartitionState.ArmedAway), later: listReply(PartitionState.ArmedAway, { hasActiveAlarm: true }), current: HAP_SECURITY.ALARM_TRIGGERED, target: HAP_SECURITY.AWAY_ARM },
      { name: 'a cleared alarm', older: listReply(PartitionState.ArmedAway, { hasActiveAlarm: true }), later: listReply(PartitionState.ArmedAway), current: HAP_SECURITY.AWAY_ARM, target: HAP_SECURITY.AWAY_ARM },
    ])('shows $name from the later read', async ({ older, later, current, target }) => {
      const { platform, id, list, registered } = setup(PartitionState.Disarmed)
      list.reply = { json: { data: [] } }
      await platform.start()
      expect(platform.handlers.has(id)).toBe(false)

      const reads: Array<{ respond: () => Promise<void> }> = []
      for (const reply of [older, later]) {
        const held = hold(list)
        const done = platform.reconcile()
        await held.started
        reads.push({ respond: () => {
          held.release(reply)
          return done
        } })
      }
      for (const read of olderFirst ? reads : reads.reverse()) {
        await read.respond()
      }

      const service = registered.find(a => a.context.id === id)!.getService(hap.Service.SecuritySystem)!
      expect(value(service, SecuritySystemCurrentState)).toBe(current)
      expect(value(service, SecuritySystemTargetState)).toBe(target)
    })
  })
})
