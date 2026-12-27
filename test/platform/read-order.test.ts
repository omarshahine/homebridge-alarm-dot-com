import type { FakeReply, FakeRoute } from '../helpers/fake-fetch.js'

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PartitionState } from '../../src/api/types.js'
import { HAP_SECURITY } from '../../src/platform/mapping.js'
import { PartitionAccessory } from '../../src/platform/partition.js'
import { AlarmDotComPlatform } from '../../src/platform/platform.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fakeHomebridge } from '../helpers/fake-homebridge.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { fixture } from '../helpers/fixtures.js'
import { hap, value } from '../helpers/hap.js'
import { standardRoutes } from '../helpers/routes.js'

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
