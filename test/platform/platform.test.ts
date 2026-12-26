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

  describe('open contact checks', () => {
    const CLOSED = 1
    const OPEN = 2
    const path = '/web/api/devices/sensors/103238342-2'

    async function bootDoor() {
      const routes = routesWithSocket()
      const route = routes.find(r => r.path === path)!
      const reply = (state: number) => {
        const sensor = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json').data[0]
        sensor.attributes.state = state
        return { json: { data: sensor } }
      }
      route.reply = reply(CLOSED)
      const booted = await boot({ reconcileIntervalMinutes: 1440 }, routes)
      const socket = FakeSocket.instances[0]
      socket.serverOpen()
      const service = booted.registered.find(a => a.displayName === 'Front Door')!.getService(hap.Service.ContactSensor)!
      return {
        ...booted,
        socket,
        route,
        reply,
        send: (eventType: number, deviceId = 2) => socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: deviceId, EventType: eventType, EventValue: 0 }),
        contact: () => value(service, hap.Characteristic.ContactSensorState),
        tampered: () => value(service, hap.Characteristic.StatusTampered),
        reads: () => booted.calls.filter(c => c.url.pathname === path).length,
      }
    }

    it('corrects a lost close event', async () => {
      const { platform, send, contact, reads, log } = await bootDoor()
      send(15)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(contact()).toBe(1)
      expect(reads()).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(contact()).toBe(0)
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('last event code: 15'))
      await vi.advanceTimersByTimeAsync(24 * 3_600_000)
      expect(reads()).toBe(1)
      platform.shutdown()
    })

    it('reads with growing pauses while the contact stays open', async () => {
      const { platform, route, reply, send, contact, tampered, reads } = await bootDoor()
      route.reply = reply(OPEN)
      send(15)
      send(7)
      let expected = 0
      for (const seconds of [30, 60, 120, 240, 480, 960, 1800, 1800]) {
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
        expect(reads()).toBe(expected)
        await vi.advanceTimersByTimeAsync(1)
        expect(reads()).toBe(++expected)
      }
      expect(contact()).toBe(1)
      expect(tampered()).toBe(1)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(1_800_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it.each(['close event', 'shutdown'])('makes no request after a %s', async (end) => {
      const { platform, send, reads } = await bootDoor()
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

    it('ignores a read that a newer open event overtakes and checks again', async () => {
      const { platform, route, reply, send, contact, reads } = await bootDoor()
      const read = Promise.withResolvers<{ json: unknown }>()
      route.reply = () => read.promise
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      send(15)
      read.resolve(reply(CLOSED))
      await vi.advanceTimersByTimeAsync(0)
      expect(contact()).toBe(1)
      expect(reads()).toBe(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      expect(reads()).toBe(2)
      platform.shutdown()
    })

    it.each([0, 9, 10])('keeps checking after a failed read and inconclusive state %i', async (state) => {
      const { platform, route, reply, send, contact } = await bootDoor()
      route.reply = { status: 500 }
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      route.reply = reply(state)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contact()).toBe(1)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('does not sign in or read while there is no session', async () => {
      const { platform, socket, send, calls } = await bootDoor()
      const client = (platform as any).client
      send(15)
      client.stopSessionUpkeep()
      socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, NewState: 0, FlagMask: 1 })
      await vi.advanceTimersByTimeAsync(1_000)
      client.loggedIn = false
      const before = calls.length
      await vi.advanceTimersByTimeAsync(600_000)
      expect(calls).toHaveLength(before)
      client.loggedIn = true
      await vi.advanceTimersByTimeAsync(30_000)
      expect(calls).toHaveLength(before + 1)
      platform.shutdown()
    })

    it('leaves the reading to polling while live updates are down', async () => {
      const { platform, socket, send, contact, reads } = await bootDoor()
      send(15)
      vi.spyOn(platform, 'reconcile').mockResolvedValue()
      ;(platform as any).startPolling()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(reads()).toBe(0)
      ;(platform as any).stopPolling()
      expect(socket.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it.each([100, 103])('refreshes on code %i and checks again when that read is still open', async (code) => {
      const { platform, route, reply, send, contact, reads } = await bootDoor()
      route.reply = reply(OPEN)
      send(code)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(contact()).toBe(1)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      expect(reads()).toBe(2)
      platform.shutdown()
    })

    it('refreshes a known device on a status frame and ignores other devices', async () => {
      const { platform, socket, send, contact, calls } = await bootDoor()
      const reconcile = vi.spyOn(platform, 'reconcile')
      send(15)
      const before = calls.length
      for (const DeviceId of [2, 3, 999]) {
        socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId, NewState: 0, FlagMask: 1 })
      }
      await vi.advanceTimersByTimeAsync(2_000)
      expect(contact()).toBe(0)
      expect(calls.slice(before).map(c => c.url.pathname)).toEqual([path])
      await vi.advanceTimersByTimeAsync(40_000)
      expect(reconcile).not.toHaveBeenCalled()
      platform.shutdown()
    })

    it('checks a contact that a full refresh found open and stops when it is removed', async () => {
      const { platform, routes, contact, reads } = await bootDoor()
      const list = routes.find(r => r.path === '/web/api/devices/sensors')!
      const sensors = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json')
      sensors.data[0].attributes.state = OPEN
      list.reply = { json: sensors }
      await platform.reconcile()
      expect(contact()).toBe(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      expect(reads()).toBe(1)

      await platform.reconcile()
      expect((platform as any).openChecks.size).toBe(1)
      list.reply = { json: { data: sensors.data.slice(1) } }
      await platform.reconcile()
      expect((platform as any).openChecks.size).toBe(0)
      platform.shutdown()
    })

    it('checks a contact that is open at startup', async () => {
      const routes = routesWithSocket()
      const sensors = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json')
      sensors.data[0].attributes.state = OPEN
      routes.find(r => r.path === '/web/api/devices/sensors')!.reply = { json: sensors }
      const { platform, registered } = await boot({}, routes)
      const service = registered.find(a => a.displayName === 'Front Door')!.getService(hap.Service.ContactSensor)!
      FakeSocket.instances[0].serverOpen()
      expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(value(service, hap.Characteristic.ContactSensorState)).toBe(0)
      platform.shutdown()
    })

    it('starts again with a short pause when a refresh read closed and then open', async () => {
      const { platform, route, reply, send, contact, reads } = await bootDoor()
      route.reply = reply(OPEN)
      send(15)
      await vi.advanceTimersByTimeAsync(30_000 + 60_000 + 120_000)
      route.reply = reply(CLOSED)
      send(100)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(contact()).toBe(0)
      route.reply = reply(OPEN)
      send(100)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(contact()).toBe(1)
      route.reply = reply(CLOSED)
      const before = reads()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contact()).toBe(0)
      expect(reads()).toBe(before + 1)
      platform.shutdown()
    })

    it.each([0, 9, 10])('stays open and keeps checking after an inconclusive refresh (state %i)', async (state) => {
      const { platform, routes, route, reply, send, contact } = await bootDoor()
      send(15)
      route.reply = reply(state)
      send(100)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(contact()).toBe(1)
      const sensors = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json')
      sensors.data[0].attributes.state = state
      routes.find(r => r.path === '/web/api/devices/sensors')!.reply = { json: sensors }
      await platform.reconcile()
      expect(contact()).toBe(1)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(28_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('does not let a delayed read override a newer one', async () => {
      const { platform, routes, route, reply, send, contact } = await bootDoor()
      const slow = Promise.withResolvers<{ json: unknown }>()
      route.reply = () => slow.promise
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      const sensors = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json')
      sensors.data[0].attributes.state = OPEN
      routes.find(r => r.path === '/web/api/devices/sensors')!.reply = { json: sensors }
      await platform.reconcile()
      slow.resolve(reply(CLOSED))
      await vi.advanceTimersByTimeAsync(0)
      expect(contact()).toBe(1)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it('does not sign in when the server rejects the session of a background read', async () => {
      const { platform, socket, route, reply, send, contact, reads, calls } = await bootDoor()
      const logins = () => calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH).length
      const before = logins()
      route.reply = { status: 401 }
      send(15)
      socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, NewState: 0, FlagMask: 1 })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads()).toBe(2)
      expect(logins()).toBe(before)
      route.reply = reply(CLOSED)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contact()).toBe(0)
      platform.shutdown()
    })

    it.each([2, 10])('applies the other fields of a read that does not confirm a close (state %i)', async (state) => {
      const { platform, registered, route, send, contact } = await bootDoor()
      const sensor = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('sensors.json').data[0]
      Object.assign(sensor.attributes, { state, lowBattery: true, isMalfunctioning: true })
      route.reply = { json: { data: sensor } }
      send(15)
      await vi.advanceTimersByTimeAsync(30_000)
      const service = registered.find(a => a.displayName === 'Front Door')!.getService(hap.Service.ContactSensor)!
      expect(contact()).toBe(1)
      expect(value(service, hap.Characteristic.StatusLowBattery)).toBe(1)
      expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
      platform.shutdown()
    })

    it('keeps tamper after a status frame', async () => {
      const { platform, socket, route, reply, send, tampered, reads } = await bootDoor()
      route.reply = reply(OPEN)
      send(15)
      send(7)
      socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, NewState: 1, FlagMask: 1 })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(reads()).toBe(1)
      expect(tampered()).toBe(1)
      platform.shutdown()
    })

    it('does not read the panel on a status frame during command recovery', async () => {
      const { platform, routes, registered, socket, calls } = await bootDoor()
      const panelPath = '/web/api/devices/partitions/103238342-1'
      const recovery = Promise.withResolvers<{ json: unknown }>()
      const partitions = fixture<{ data: Array<{ attributes: Record<string, unknown> }> }>('partitions.json')
      let panelReads = 0
      routes.push(
        { method: 'POST', path: `${panelPath}/armAway`, reply: () => {
          throw new DOMException('timeout', 'TimeoutError')
        } },
        { method: 'GET', path: panelPath, reply: () => ++panelReads === 1 ? recovery.promise : { json: partitions } },
      )
      const service = registered.find(a => a.displayName === 'Home')!.getService(hap.Service.SecuritySystem)!
      await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(hap.Characteristic.SecuritySystemTargetState.AWAY_ARM)
      await vi.advanceTimersByTimeAsync(0)
      expect(panelReads).toBe(1)
      const before = calls.length
      socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 1, NewState: 1, FlagMask: 1 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(panelReads).toBe(1)
      expect(calls).toHaveLength(before)
      recovery.resolve({ json: partitions })
      await vi.advanceTimersByTimeAsync(0)
      platform.shutdown()
    })

    it('makes 20 reads for a contact that stays open for 8 hours', async () => {
      const { platform, route, reply, send, reads } = await bootDoor()
      route.reply = reply(OPEN)
      send(15)
      await vi.advanceTimersByTimeAsync(8 * 3_600_000)
      expect(reads()).toBe(20)
      platform.shutdown()
    })

    it('logs no device ID for an event of an unknown device', async () => {
      const { platform, send, log } = await boot({ logLevel: 'debug' }).then(booted => ({
        ...booted,
        send: (eventType: number) => FakeSocket.instances[0].serverMessage({ EventDateUtc: 'x', UnitId: 555000111, DeviceId: 77, EventType: eventType, EventValue: 0 }),
      }))
      FakeSocket.instances[0].serverOpen()
      send(777)
      send(15)
      const lines = [log.debug, log.info, log.warn, log.error].flatMap(fn => (fn as any).mock.calls.flat()).join('\n')
      expect(lines).toContain('for an unknown device')
      expect(lines).not.toContain('555000111')
      platform.shutdown()
    })

    it('logs an unknown event code once without device details', async () => {
      const { platform, send, log } = await bootDoor()
      for (const code of [777, 777, 100, 15, 0]) {
        send(code)
      }
      send(777, 3)
      const lines = (log.info as any).mock.calls.map((c: unknown[]) => c[0]).filter((m: string) => m.includes('event code'))
      expect(lines).toEqual(['Alarm.com sent an unknown event code: 777'])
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
