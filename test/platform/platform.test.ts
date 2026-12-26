import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuthStore } from '../../src/api/auth-store.js'
import { PartitionState } from '../../src/api/types.js'
import { AlarmDotComPlatform } from '../../src/platform/platform.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fakeHomebridge } from '../helpers/fake-homebridge.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { fixture } from '../helpers/fixtures.js'
import { hap, value } from '../helpers/hap.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

let storage: string

beforeEach(async () => {
  vi.useFakeTimers()
  FakeSocket.reset()
  storage = await mkdtemp(join(tmpdir(), 'adc-platform-'))
})
afterEach(() => vi.useRealTimers())

function routesWithSocket(extra = standardRoutes()) {
  extra.push(
    { path: '/web/api/websockets/token', reply: { json: { value: 'TOK', metaData: { endpoint: 'wss://webskt.alarm.com:8443' }, errors: [] }, headers: { 'content-type': 'application/json' } } },
    { path: '/web/KeepAlive.aspx', reply: { text: 'OK' } },
    { path: '/web/api/devices/sensors/103238342-2', reply: { json: { data: fixture<{ data: unknown[] }>('sensors.json').data[0] } } },
    { path: '/web/api/devices/waterSensors/103238342-9', reply: { json: { data: fixture<{ data: unknown[] }>('water-sensors.json').data[0] } } },
  )
  return extra
}

async function boot(config: Record<string, unknown> = {}, routes = routesWithSocket()) {
  const fake = createFakeFetch(routes)
  const hb = fakeHomebridge(storage)
  const platform = new AlarmDotComPlatform(hb.log, { platform: 'AlarmDotCom', username: 'user@example.com', password: 'pw', ...config } as any, hb.api, { fetch: fake.fetch, WebSocketImpl: FakeSocket as any })
  await platform.start()
  await vi.advanceTimersByTimeAsync(0)
  return { platform, ...hb, ...fake }
}

describe('alarmDotComPlatform', () => {
  it('polls immediately when an upgrade stalls and stops polling when it connects', async () => {
    const { platform } = await boot({ pollIntervalSeconds: 30 })
    const reconcile = vi.spyOn(platform, 'reconcile')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(reconcile).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(reconcile).toHaveBeenCalledOnce()
    FakeSocket.instances[0].serverOpen()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(reconcile).toHaveBeenCalledOnce()
    platform.shutdown()
  })

  it('registers partition and supported sensors, skipping the key fob', async () => {
    const { platform, registered, log } = await boot()
    expect(registered.map(a => a.displayName).sort()).toEqual(['Front Door', 'Hall Smoke', 'Home', 'Laundry Leak', 'Living Room Motion'])
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Key Fob'))

    await platform.reconcile()
    const keyFobLogs = (log.info as any).mock.calls.filter((call: unknown[]) => typeof call[0] === 'string' && call[0].includes('Key Fob'))
    expect(keyFobLogs).toHaveLength(1)
    platform.shutdown()
  })

  it('honours ignoredDevices and restores cached accessories without duplicates', async () => {
    const first = await boot({ ignoredDevices: ['103238342-4'] })
    expect(first.registered.map(a => a.displayName)).not.toContain('Hall Smoke')
    first.platform.shutdown()

    const fake = createFakeFetch(routesWithSocket())
    const hb = fakeHomebridge(storage)
    const platform = new AlarmDotComPlatform(hb.log, { platform: 'AlarmDotCom', username: 'user@example.com', password: 'pw' } as any, hb.api, { fetch: fake.fetch, WebSocketImpl: FakeSocket as any })
    for (const cached of first.registered) {
      platform.configureAccessory(cached)
    }
    await platform.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(hb.api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect((hb.api.registerPlatformAccessories as any).mock.calls[0][2].map((a: any) => a.displayName)).toEqual(['Hall Smoke'])
    platform.shutdown()
  })

  it('applies websocket events to accessories and refreshes on unmapped events', async () => {
    const { platform, registered, calls } = await boot()
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, EventType: 15, EventValue: 0 })
    const door = registered.find(a => a.displayName === 'Front Door')!
    expect(door.getService(hap.Service.ContactSensor)!.getCharacteristic(hap.Characteristic.ContactSensorState).value).toBe(1)
    socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, EventType: 100, EventValue: 0 })
    await vi.advanceTimersByTimeAsync(2_500)
    expect(calls.some(c => c.url.pathname === '/web/api/devices/sensors/103238342-2')).toBe(true)
    platform.shutdown()
  })

  it('preserves live state, bypass, and tamper while applying a single-device refresh', async () => {
    const routes = routesWithSocket()
    const { platform, registered } = await boot({}, routes)
    const accessory = registered.find(a => a.displayName === 'Front Door')!
    const id = String(accessory.context.id)
    const [unitId, deviceId] = id.split('-').map(Number)
    const route = routes.find(route => route.path === `/web/api/devices/sensors/${id}`)!
    const refresh = Promise.withResolvers<{ json: unknown }>()
    const started = Promise.withResolvers<void>()
    route.reply = () => {
      started.resolve()
      return refresh.promise
    }
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const send = (eventType: number) => socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: eventType, EventValue: 0 })
    send(100)
    await vi.advanceTimersByTimeAsync(2_500)
    await started.promise
    send(15)
    send(13)
    send(7)
    const sensor = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json').data[0]
    sensor.attributes.lowBattery = true
    refresh.resolve({ json: { data: sensor } })
    await vi.advanceTimersByTimeAsync(0)
    const service = accessory.getService(hap.Service.ContactSensor)!
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
    expect(value(service, hap.Characteristic.StatusActive)).toBe(false)
    expect(value(service, hap.Characteristic.StatusTampered)).toBe(1)
    expect(value(service, hap.Characteristic.StatusLowBattery)).toBe(1)
    platform.shutdown()
  })

  it('discards a single-device refresh that completes after its handler was replaced', async () => {
    const routes = routesWithSocket()
    const { platform, log } = await boot({}, routes)
    const sensors = fixture<{ data: Array<{ id: string }> }>('sensors.json')
    const sensor = sensors.data[0]
    const retired = platform.handlers.get(sensor.id)!
    const updateRetired = vi.spyOn(retired, 'update')
    const listRoute = routes.find(route => route.path === '/web/api/devices/sensors')!
    const deviceRoute = routes.find(route => route.path === `/web/api/devices/sensors/${sensor.id}`)!
    const refresh = Promise.withResolvers<{ json: unknown }>()
    const started = Promise.withResolvers<void>()
    deviceRoute.reply = () => {
      started.resolve()
      return refresh.promise
    }

    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const [unitId, deviceId] = sensor.id.split('-').map(Number)
    socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: 100, EventValue: 0 })
    await vi.advanceTimersByTimeAsync(2_500)
    await started.promise

    listRoute.reply = { json: { data: sensors.data.slice(1) } }
    await platform.reconcile()
    expect(platform.handlers.has(sensor.id)).toBe(false)
    listRoute.reply = { json: sensors }
    await platform.reconcile()
    const replacement = platform.handlers.get(sensor.id)!
    expect(replacement).toBeDefined()
    expect(replacement).not.toBe(retired)
    const updateReplacement = vi.spyOn(replacement, 'update')

    refresh.resolve({ json: { data: sensor } })
    await vi.advanceTimersByTimeAsync(0)
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Could not refresh'))
    expect(updateRetired).not.toHaveBeenCalled()
    expect(updateReplacement).not.toHaveBeenCalled()
    platform.shutdown()
  })

  it.each(['scheduled sensor', 'unconfirmed command'] as const)('accepts the retried %s refresh after a live event during reauthentication', async (refreshKind) => {
    const routes = routesWithSocket()
    const { platform, registered } = await boot({}, routes)
    const sensor = refreshKind === 'scheduled sensor'
    const accessory = registered.find(a => a.displayName === (sensor ? 'Front Door' : 'Home'))!
    const id = String(accessory.context.id)
    const path = `/web/api/devices/${sensor ? 'sensors' : 'partitions'}/${id}`
    const fixtureName = sensor ? 'sensors.json' : 'partitions.json'
    const resource = fixture<{ data: unknown[] }>(fixtureName).data[0]
    let attempts = 0
    const read = { method: 'GET' as const, path, reply: () => ++attempts === 1 ? { status: 401 } : { json: { data: resource } } }
    routes.unshift(read)

    const login = routes.find(route => route.path === '/login')!
    const original = login.reply
    const loginStarted = Promise.withResolvers<void>()
    const resumeLogin = Promise.withResolvers<void>()
    login.reply = async (request) => {
      loginStarted.resolve()
      await resumeLogin.promise
      return typeof original === 'function' ? original(request) : original
    }
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const [unitId, deviceId] = id.split('-').map(Number)
    const send = (eventType: number) => socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: eventType, EventValue: 0 })
    const characteristic = sensor ? hap.Characteristic.ContactSensorState : hap.Characteristic.SecuritySystemCurrentState
    const service = accessory.getService(sensor ? hap.Service.ContactSensor : hap.Service.SecuritySystem)!
    if (sensor) {
      send(100)
    } else {
      routes.push({ method: 'POST', path: `${path}/armAway`, reply: () => {
        throw new TypeError('fetch failed')
      } })
      await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(hap.Characteristic.SecuritySystemTargetState.AWAY_ARM)
    }
    await vi.advanceTimersByTimeAsync(2_500)
    await loginStarted.promise
    expect(attempts).toBe(1)

    send(sensor ? 15 : 1)
    expect(value(service, characteristic)).toBe(sensor ? 1 : hap.Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED)
    await vi.advanceTimersByTimeAsync(20_000)
    resumeLogin.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(attempts).toBe(2)
    expect(value(service, characteristic)).toBe(sensor ? 0 : hap.Characteristic.SecuritySystemCurrentState.DISARMED)
    platform.shutdown()
  })

  it('reconciles after a long websocket outage but not after a routine idle-drop reconnect', async () => {
    const { platform, calls } = await boot()
    const systemCalls = () => calls.filter(c => c.url.pathname === '/web/api/systems/systems/13276704').length
    const before = systemCalls()

    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1006)
    await vi.advanceTimersByTimeAsync(10_000)
    FakeSocket.instances[1].serverOpen()
    await vi.advanceTimersByTimeAsync(0)
    expect(systemCalls()).toBe(before)

    FakeSocket.instances[1].serverClose(1006)
    await vi.advanceTimersByTimeAsync(45_000)
    FakeSocket.instances[2].serverOpen()
    await vi.advanceTimersByTimeAsync(0)
    expect(systemCalls()).toBe(before + 1)
    platform.shutdown()
  })

  it.each([
    new DOMException('timeout', 'TimeoutError'),
    new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) }),
  ])('sends one POST and reads panel state when the command response is lost (%s)', async (error) => {
    const refresh = Promise.withResolvers<{ json: unknown }>()
    const sequence: string[] = []
    const routes = routesWithSocket()
    routes.push(
      { method: 'POST', path: '/web/api/devices/partitions/103238342-1/armAway', reply: () => {
        sequence.push('POST')
        throw error
      } },
      { method: 'GET', path: '/web/api/devices/partitions/103238342-1', reply: () => {
        sequence.push('refresh')
        return refresh.promise
      } },
    )
    const { platform, registered, log } = await boot({}, routes)
    const service = registered.find(a => a.displayName === 'Home')!.getService(hap.Service.SecuritySystem)!
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(hap.Characteristic.SecuritySystemTargetState.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    expect(sequence).toEqual(['POST', 'refresh'])
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Unconfirmed arm (away)'))
    const doc = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('partitions.json')
    doc.data[0].attributes.state = PartitionState.ArmedStay
    doc.data[0].attributes.desiredState = PartitionState.ArmedStay
    refresh.resolve({ json: doc })
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(hap.Characteristic.SecuritySystemTargetState.STAY_ARM)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(hap.Characteristic.SecuritySystemCurrentState.STAY_ARM)
    expect(sequence).toEqual(['POST', 'refresh'])
    platform.shutdown()
  })

  it('accepts device data read after a live event during the system lookup', async () => {
    const routes = routesWithSocket()
    const { platform, registered } = await boot({}, routes)
    const route = routes.find(route => String(route.path).startsWith('/web/api/systems/systems/'))!
    const system = Promise.withResolvers<{ json: unknown }>()
    const started = Promise.withResolvers<void>()
    route.reply = () => {
      started.resolve()
      return system.promise
    }
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const accessory = registered.find(a => a.displayName === 'Front Door')!
    const [unitId, deviceId] = String(accessory.context.id).split('-').map(Number)
    const door = accessory.getService(hap.Service.ContactSensor)!
    const reconcile = platform.reconcile()
    await started.promise
    socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: 15, EventValue: 0 })
    expect(value(door, hap.Characteristic.ContactSensorState)).toBe(1)

    await vi.advanceTimersByTimeAsync(20_000)
    system.resolve({ json: fixture('system.json') })
    await reconcile
    expect(value(door, hap.Characteristic.ContactSensorState)).toBe(0)
    platform.shutdown()
  })

  it.each([
    { event: 1, current: hap.Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED, target: hap.Characteristic.SecuritySystemTargetState.STAY_ARM },
    { event: 10, current: hap.Characteristic.SecuritySystemCurrentState.AWAY_ARM, target: hap.Characteristic.SecuritySystemTargetState.AWAY_ARM },
  ])('preserves newer websocket state per device during a full reconcile (event $event)', async ({ event, current, target }) => {
    const routes = routesWithSocket()
    const route = routes.find(route => route.path === '/web/api/devices/partitions')!
    const { platform, registered } = await boot({}, routes)
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const refresh = Promise.withResolvers<{ json: unknown }>()
    const started = Promise.withResolvers<void>()
    route.reply = () => {
      started.resolve()
      return refresh.promise
    }
    const sensors = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json')
    sensors.data[0].attributes.lowBattery = true
    sensors.data[0].attributes.isBypassed = true
    routes.find(route => route.path === '/web/api/devices/sensors')!.reply = { json: sensors }
    const reconcile = platform.reconcile()
    await started.promise
    const panelAccessory = registered.find(a => a.displayName === 'Home')!
    const doorAccessory = registered.find(a => a.displayName === 'Front Door')!
    for (const [accessory, eventType] of [[panelAccessory, event], [doorAccessory, 15]] as const) {
      const [unitId, deviceId] = String(accessory.context.id).split('-').map(Number)
      socket.serverMessage({ EventDateUtc: 'x', UnitId: unitId, DeviceId: deviceId, EventType: eventType, EventValue: 0 })
    }
    const service = panelAccessory.getService(hap.Service.SecuritySystem)!
    const door = doorAccessory.getService(hap.Service.ContactSensor)!
    const partitions = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('partitions.json')
    partitions.data[0].attributes.needsClearIssuesPrompt = true
    partitions.data[0].attributes.state = PartitionState.ArmedStay
    partitions.data[0].attributes.desiredState = PartitionState.ArmedStay
    refresh.resolve({ json: partitions })
    await reconcile
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(current)
    expect(value(door, hap.Characteristic.ContactSensorState)).toBe(1)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(target)
    expect(value(door, hap.Characteristic.StatusLowBattery)).toBe(1)
    expect(value(door, hap.Characteristic.StatusActive)).toBe(false)

    await vi.advanceTimersByTimeAsync(20_000)
    await platform.reconcile()
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(hap.Characteristic.SecuritySystemCurrentState.STAY_ARM)
    expect(value(door, hap.Characteristic.ContactSensorState)).toBe(0)
    platform.shutdown()
  })

  it('skips accessory updates and unregistering when a snapshot completes after shutdown', async () => {
    const routes = routesWithSocket()
    const { platform, api, emitter, log } = await boot({}, routes)
    const sensors = fixture<{ data: Array<{ id: string }> }>('sensors.json')
    const [retained, removed] = sensors.data
    const retainedHandler = platform.handlers.get(retained.id)!
    const updateRetained = vi.spyOn(retainedHandler, 'update')
    expect(platform.handlers.has(removed.id)).toBe(true)

    const listRoute = routes.find(route => route.path === '/web/api/devices/sensors')!
    const refresh = Promise.withResolvers<{ json: unknown }>()
    const started = Promise.withResolvers<void>()
    listRoute.reply = () => {
      started.resolve()
      return refresh.promise
    }
    const reconcile = platform.reconcile()
    await started.promise

    emitter.emit('shutdown')
    refresh.resolve({ json: { data: [retained] } })
    await reconcile

    expect(log.error).not.toHaveBeenCalled()
    expect(updateRetained).not.toHaveBeenCalled()
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(platform.handlers.has(removed.id)).toBe(true)
  })

  it('logs a remedy and stops on invalid credentials', async () => {
    const { log, registered, calls } = await boot({}, routesWithSocket(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' })))
    expect(registered).toHaveLength(0)
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/username or password/i))
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(1)
  })

  it('preserves a per-device StatusFault across reconciles', async () => {
    const { platform, registered } = await boot()
    const smoke = registered.find(a => a.displayName === 'Hall Smoke')!
    expect(smoke.getService(hap.Service.SmokeSensor)!.getCharacteristic(hap.Characteristic.StatusFault).value).toBe(1)

    await platform.reconcile()
    expect(smoke.getService(hap.Service.SmokeSensor)!.getCharacteristic(hap.Characteristic.StatusFault).value).toBe(1)
    platform.shutdown()
  })

  it('always schedules a single-device refresh for water sensor frames instead of trusting event codes', async () => {
    const { platform, registered, calls } = await boot()
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const laundry = registered.find(a => a.displayName === 'Laundry Leak')!
    const before = value(laundry.getService(hap.Service.LeakSensor)!, hap.Characteristic.LeakDetected)
    socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 9, EventType: 15, EventValue: 0 })
    expect(value(laundry.getService(hap.Service.LeakSensor)!, hap.Characteristic.LeakDetected)).toBe(before)
    await vi.advanceTimersByTimeAsync(2_500)
    expect(calls.some(c => c.url.pathname === '/web/api/devices/waterSensors/103238342-9')).toBe(true)
    platform.shutdown()
  })

  describe('contact checks', () => {
    const CLOSED = 1
    const OPEN = 2
    const DOOR = '103238342-2'
    const LIST = '/web/api/devices/sensors'
    interface SensorList { data: Array<{ id: string, attributes: Record<string, unknown> }> }

    /** The fixture plus extra contacts, so that several contacts can be open at once. */
    async function bootDoors(count = 1, config: Record<string, unknown> = {}) {
      const list = fixture<SensorList>('sensors.json')
      const ids = [DOOR]
      for (let i = 1; i < count; i++) {
        const id = `103238342-${100 + i}`
        ids.push(id)
        list.data.push({ ...structuredClone(list.data[0]), id })
      }
      const system = fixture<any>('system.json')
      const resource = Array.isArray(system.data) ? system.data[0] : system.data
      resource.relationships.sensors.data.push(...ids.slice(1).map(id => ({ id, type: 'devices/sensor' })))
      const routes = routesWithSocket()
      routes.find(r => String(r.path).startsWith('/web/api/systems/systems/'))!.reply = { json: system }
      const route = routes.find(r => r.path === LIST)!
      const reply = (states: Record<string, number> = {}) => {
        const doc = structuredClone(list)
        for (const sensor of doc.data) {
          sensor.attributes.state = states[sensor.id] ?? sensor.attributes.state
        }
        return { json: doc }
      }
      route.reply = reply()
      const booted = await boot({ reconcileIntervalMinutes: 1440, ...config }, routes)
      const socket = FakeSocket.instances[0]
      socket.serverOpen()
      booted.calls.length = 0
      const service = (id: string) => booted.registered.find(a => a.context.id === id)!.getService(hap.Service.ContactSensor)!
      return {
        ...booted,
        ids,
        socket,
        route,
        reply,
        send: (eventType: number, id = DOOR) => {
          const [UnitId, DeviceId] = id.split('-').map(Number)
          socket.serverMessage({ EventDateUtc: 'x', UnitId, DeviceId, EventType: eventType, EventValue: 0 })
        },
        contact: (id = DOOR) => value(service(id), hap.Characteristic.ContactSensorState),
        tampered: () => value(service(DOOR), hap.Characteristic.StatusTampered),
        reads: () => booted.calls.filter(c => c.url.pathname === LIST).length,
        logins: () => booted.calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH).length,
      }
    }

    it('corrects a lost close event, reads once more, and then stops', async () => {
      const { platform, send, contact, reads, log } = await bootDoors()
      send(15)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(contact()).toBe(1)
      expect(reads()).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(contact()).toBe(0)
      expect(log.info).toHaveBeenCalledWith('Corrected 1 contact sensor after a missed live event')
      await vi.advanceTimersByTimeAsync(59_999)
      expect(reads()).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toBe(2)
      await vi.advanceTimersByTimeAsync(23 * 3_600_000)
      expect(reads()).toBe(2)
      platform.shutdown()
    })

    it('reads with growing pauses, 20 times in 8 hours, and keeps tamper', async () => {
      const { platform, route, reply, send, contact, tampered, reads } = await bootDoors()
      route.reply = reply({ [DOOR]: OPEN })
      send(15)
      send(7)
      let expected = 0
      for (const seconds of [30, 60, 120, 240, 480, 960, 1800, 1800]) {
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
        expect(reads()).toBe(expected)
        await vi.advanceTimersByTimeAsync(1)
        expect(reads()).toBe(++expected)
      }
      await vi.advanceTimersByTimeAsync(8 * 3_600_000 - 5_490_000)
      expect(reads()).toBe(20)
      expect(contact()).toBe(1)
      expect(tampered()).toBe(1)
      platform.shutdown()
    })

    it('reads 32 open contacts with one request', async () => {
      const { platform, ids, route, reply, send, contact, calls } = await bootDoors(32)
      route.reply = reply(Object.fromEntries(ids.map(id => [id, OPEN])))
      ids.forEach(id => send(15, id))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(calls.filter(c => c.url.pathname.startsWith('/web/api/devices'))).toHaveLength(1)
      expect(calls.at(-1)!.url.searchParams.getAll('ids[]')).toEqual(ids)
      route.reply = reply()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(calls.filter(c => c.url.pathname.startsWith('/web/api/devices'))).toHaveLength(2)
      expect(ids.map(id => contact(id))).toEqual(ids.map(() => 0))
      platform.shutdown()
    })

    it.each([401, 429, 500, 503])('pauses all contacts after HTTP %i without signing in', async (status) => {
      const { platform, ids, route, reply, send, contact, reads, logins } = await bootDoors(32)
      ;(platform as any).client.stopSessionUpkeep()
      route.reply = { status }
      ids.slice(1).forEach(id => send(15, id))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads()).toBe(1)
      // A new open contact must not shorten the pause.
      send(15)
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
      expect(reads()).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toBe(2)
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(reads()).toBe(2)
      route.reply = reply()
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toBe(3)
      expect(contact()).toBe(0)
      expect(logins()).toBe(0)
      platform.shutdown()
    })

    it('keeps the pause after a failure when all contacts close and one opens again', async () => {
      const { platform, route, send, reads } = await bootDoors()
      route.reply = { status: 429 }
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      send(0)
      send(15)
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
      expect(reads()).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toBe(2)
      platform.shutdown()
    })

    it('does not restart the pause on a repeated open event', async () => {
      const { platform, route, reply, send, reads } = await bootDoors()
      route.reply = reply({ [DOOR]: OPEN })
      for (let second = 0; second < 90; second += 10) {
        send(15)
        await vi.advanceTimersByTimeAsync(10_000)
      }
      expect(reads()).toBe(2)
      send(15)
      await vi.advanceTimersByTimeAsync(119_999)
      expect(reads()).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(reads()).toBe(3)
      platform.shutdown()
    })

    it('checks a newly opened contact soon although another one has been open for hours', async () => {
      const { platform, ids, route, reply, send, contact, reads } = await bootDoors(2)
      route.reply = reply({ [ids[1]]: OPEN })
      send(15, ids[1])
      await vi.advanceTimersByTimeAsync(4 * 3_600_000)
      const before = reads()
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads()).toBe(before + 1)
      expect(contact()).toBe(0)
      expect(contact(ids[1])).toBe(1)
      platform.shutdown()
    })

    it.each(['close event', 'shutdown'])('makes no request after a %s', async (end) => {
      const { platform, send, reads } = await bootDoors()
      send(15)
      if (end === 'shutdown') {
        platform.shutdown()
      } else {
        send(0)
      }
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(reads()).toBe(0)
      platform.shutdown()
    })

    it.each([
      { live: 'open', code: 15, stale: CLOSED, shown: 1 },
      { live: 'closed', code: 0, stale: OPEN, shown: 0 },
    ])('does not reverse a live $live event with a REST answer read shortly after it', async ({ code, stale, shown }) => {
      const { platform, route, reply, send, contact, reads } = await bootDoors()
      send(code === 0 ? 15 : 0)
      send(code)
      route.reply = reply({ [DOOR]: stale })
      await vi.advanceTimersByTimeAsync(19_000)
      await platform.reconcile()
      expect(contact()).toBe(shown)
      // The next check decides, also when no contact is open.
      const before = reads()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads()).toBe(before + 1)
      expect(contact()).toBe(1 - shown)
      platform.shutdown()
    })

    it('does not reverse a live event of one contact in a check that another contact started', async () => {
      const { platform, ids, route, reply, send, contact } = await bootDoors(2)
      route.reply = reply({ [ids[1]]: OPEN })
      send(15, ids[1])
      await vi.advanceTimersByTimeAsync(20_000)
      send(15)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(contact()).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('keeps an event that arrives while a check is in flight, with one request at a time', async () => {
      const { platform, ids, route, reply, send, contact, reads } = await bootDoors(2)
      const slow = Promise.withResolvers<{ json: unknown }>()
      route.reply = () => slow.promise
      send(15)
      send(15, ids[1])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact(ids[1])).toBe(1)
      send(0)
      send(15)
      await vi.advanceTimersByTimeAsync(300_000)
      route.reply = reply()
      slow.resolve(reply())
      await vi.advanceTimersByTimeAsync(0)
      expect(reads()).toBe(1)
      expect(contact()).toBe(1)
      expect(contact(ids[1])).toBe(0)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('corrects an old closed answer one minute later, also after long pauses', async () => {
      const { platform, route, reply, send, contact, reads } = await bootDoors()
      route.reply = reply({ [DOOR]: OPEN })
      send(15)
      await vi.advanceTimersByTimeAsync(4 * 3_600_000)
      route.reply = reply()
      // A full refresh gets the old answer; another one soon after does not confirm it.
      await platform.reconcile()
      expect(contact()).toBe(0)
      await vi.advanceTimersByTimeAsync(5_000)
      await platform.reconcile()
      route.reply = reply({ [DOOR]: OPEN })
      const before = reads()
      await vi.advanceTimersByTimeAsync(55_000)
      expect(reads()).toBe(before + 1)
      expect(contact()).toBe(1)
      platform.shutdown()
    })

    it('needs no second read when a live event confirms the close', async () => {
      const { platform, send, contact, reads } = await bootDoors()
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      send(0)
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(reads()).toBe(1)
      platform.shutdown()
    })

    it('orders two reads that start in the same millisecond', async () => {
      const { platform, route, reply, send, contact, reads } = await bootDoors()
      send(15)
      await vi.advanceTimersByTimeAsync(25_000)
      const older = Promise.withResolvers<{ json: unknown }>()
      route.reply = () => older.promise
      const now = Date.now()
      const refresh = platform.reconcile()
      await vi.advanceTimersByTimeAsync(0)
      route.reply = reply({ [DOOR]: OPEN })
      await (platform as any).checkContacts()
      expect(reads()).toBe(1)
      older.resolve(reply())
      await refresh
      expect(Date.now()).toBe(now)
      expect(reads()).toBe(2)
      expect(contact()).toBe(1)
      platform.shutdown()
    })

    it('does not let a slow check override a newer full refresh', async () => {
      const { platform, route, reply, send, contact } = await bootDoors()
      const slow = Promise.withResolvers<{ json: unknown }>()
      route.reply = () => slow.promise
      send(15)
      await vi.advanceTimersByTimeAsync(31_000)
      route.reply = reply({ [DOOR]: OPEN })
      await platform.reconcile()
      slow.resolve(reply())
      await vi.advanceTimersByTimeAsync(0)
      expect(contact()).toBe(1)
      platform.shutdown()
    })

    it.each([0, 9, 10])('stays open and keeps checking after inconclusive state %i', async (state) => {
      const { platform, route, reply, send, contact } = await bootDoors()
      route.reply = reply({ [DOOR]: state })
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(1)
      await platform.reconcile()
      expect(contact()).toBe(1)
      route.reply = reply()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('checks a contact that a full refresh found open and stops when it is removed', async () => {
      const { platform, route, reply, contact, reads } = await bootDoors()
      const open = reply({ [DOOR]: OPEN })
      route.reply = open
      await platform.reconcile()
      expect(contact()).toBe(1)
      route.reply = { json: { data: open.json.data.slice(1) } }
      await platform.reconcile()
      const before = reads()
      await vi.advanceTimersByTimeAsync(3_600_000)
      expect(reads()).toBe(before)
      platform.shutdown()
    })

    it('checks a contact that is open at startup', async () => {
      const routes = routesWithSocket()
      const list = fixture<SensorList>('sensors.json')
      list.data[0].attributes.state = OPEN
      const route = routes.find(r => r.path === LIST)!
      route.reply = { json: list }
      const { platform, registered } = await boot({}, routes)
      const service = registered.find(a => a.context.id === DOOR)!.getService(hap.Service.ContactSensor)!
      FakeSocket.instances[0].serverOpen()
      expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
      route.reply = { json: fixture('sensors.json') }
      await vi.advanceTimersByTimeAsync(30_000)
      expect(value(service, hap.Characteristic.ContactSensorState)).toBe(0)
      platform.shutdown()
    })

    it('does not read while there is no session or while polling', async () => {
      const { platform, send, contact, calls } = await bootDoors()
      const client = (platform as any).client
      client.stopSessionUpkeep()
      send(15)
      client.loggedIn = false
      await vi.advanceTimersByTimeAsync(600_000)
      expect(calls).toHaveLength(0)
      client.loggedIn = true
      vi.spyOn(platform, 'reconcile').mockResolvedValue()
      ;(platform as any).startPolling()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(calls).toHaveLength(0)
      ;(platform as any).stopPolling()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(calls).toHaveLength(1)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('starts no read on status frames', async () => {
      const { platform, ids, socket, calls } = await bootDoors(32)
      for (let wave = 0; wave < 3; wave++) {
        for (const id of [...ids, '103238342-1', '103238342-3', '103238342-9']) {
          const [UnitId, DeviceId] = id.split('-').map(Number)
          socket.serverMessage({ EventDateUtc: 'x', UnitId, DeviceId, NewState: 1, FlagMask: 1 })
        }
        await vi.advanceTimersByTimeAsync(2_000)
      }
      await vi.advanceTimersByTimeAsync(40_000)
      expect(calls).toHaveLength(0)
      platform.shutdown()
    })

    it('logs an unknown event code once', async () => {
      const { platform, send, log } = await bootDoors()
      ;[777, 777, 100, 101, 103, 15, 0].forEach(code => send(code))
      send(777, '103238342-3')
      const lines = (log.info as any).mock.calls.map((c: unknown[]) => c[0]).filter((m: string) => m.includes('event code'))
      expect(lines).toEqual(['Alarm.com sent an unknown event code: 777'])
      platform.shutdown()
    })

    it('logs no device ID for events, checks and single-device reads', async () => {
      const { platform, routes, route, send, log, reads } = await bootDoors(1, { logLevel: 'debug' })
      const single = routes.find(r => r.path === `${LIST}/${DOOR}`)!
      for (const fn of [log.debug, log.info, log.warn, log.error]) {
        (fn as any).mockClear()
      }
      send(777)
      send(777, '555000111-77')
      await vi.advanceTimersByTimeAsync(2_000)
      single.reply = { status: 500 }
      send(100)
      send(15)
      route.reply = { status: 500 }
      await vi.advanceTimersByTimeAsync(40_000)
      expect(reads()).toBeGreaterThan(0)
      const lines = [log.debug, log.info, log.warn, log.error].flatMap(fn => (fn as any).mock.calls.flat()).join('\n')
      expect(lines).toContain('for an unknown device')
      expect(lines).toContain('Could not refresh a device: HTTP 500')
      expect(lines).toContain('Could not check open contact sensors (HTTP 500)')
      expect(lines).not.toMatch(/\d+-\d+/)
      platform.shutdown()
    })
  })

  it('reconnects a healthy stream on contextReloaded only when disconnected', async () => {
    const { platform } = await boot()
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    const client = (platform as any).client
    client.emit('contextReloaded')
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeSocket.instances).toHaveLength(1)

    socket.serverClose(1006)
    client.emit('contextReloaded')
    await vi.advanceTimersByTimeAsync(0)
    expect(FakeSocket.instances).toHaveLength(2)
    platform.shutdown()
  })

  it('persists rotated tokens and seeds auth.json from config.twoFactorToken', async () => {
    const routes = routesWithSocket(standardRoutes({ sessionCookies: ['afg=AFGKEY; path=/', 'twoFactorAuthenticationId=ROTATED; path=/'] }))
    const { platform } = await boot({ twoFactorToken: 'SEED' }, routes)
    let stored = await new AuthStore(storage).load('user@example.com')
    for (let i = 0; i < 50 && stored?.token !== 'ROTATED'; i++) {
      await vi.advanceTimersByTimeAsync(10)
      stored = await new AuthStore(storage).load('user@example.com')
    }
    expect(stored?.token).toBe('ROTATED')
    platform.shutdown()
  })
})
