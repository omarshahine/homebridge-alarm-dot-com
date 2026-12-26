import type { DeviceEvent } from '../../src/api/types.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AlarmDotComClient } from '../../src/api/client.js'
import { SessionExpiredError } from '../../src/api/errors.js'
import { PartitionState, SensorState } from '../../src/api/types.js'
import { EventStream, parseFrame } from '../../src/api/websocket.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { standardRoutes } from '../helpers/routes.js'

describe('parseFrame', () => {
  const base = { EventDateUtc: '2026-08-31T20:00:00Z', UnitId: 103238342, DeviceId: 1, EventValue: 0, CorrelatedId: null, QstringForExtraData: '', DeviceType: 1 }

  it('maps partition arming events', () => {
    expect(parseFrame(JSON.stringify({ ...base, EventType: 9 }))).toEqual({ deviceId: '103238342-1', eventType: 9, partitionState: PartitionState.ArmedStay })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 113 }))).toMatchObject({ partitionState: PartitionState.ArmedNight })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 8 }))).toMatchObject({ partitionState: PartitionState.Disarmed })
  })

  it('maps alarm, sensor, bypass and tamper events', () => {
    expect(parseFrame(JSON.stringify({ ...base, EventType: 1 }))).toMatchObject({ alarm: 'triggered' })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 238 }))).toMatchObject({ alarm: 'cancelled' })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 15 }))).toEqual({ deviceId: '103238342-2', eventType: 15, sensorState: SensorState.Open })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 0 }))).toMatchObject({ sensorState: SensorState.Closed })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 13 }))).toMatchObject({ bypassed: true })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 35 }))).toMatchObject({ bypassed: false })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 7 }))).toMatchObject({ tampered: true })
  })

  it('returns a bare event for unknown types and ignores non-event frames', () => {
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 999 }))).toEqual({ deviceId: '103238342-2', eventType: 999 })
    expect(parseFrame(JSON.stringify({ ChangeDateUtc: 'x', UnitId: 1, DeviceId: 2, Property: 1, PropertyValue: 7000 }))).toBeUndefined()
    expect(parseFrame('not json')).toBeUndefined()
  })

  it('reports a status frame as a change without a state', () => {
    expect(parseFrame(JSON.stringify({ EventDateUtc: 'x', UnitId: 1, DeviceId: 2, NewState: 1, FlagMask: 1 }))).toEqual({ deviceId: '1-2' })
  })
})

describe('alarmDotComClient.getWebSocketUrl', () => {
  it('fetches a token and builds the endpoint URL', async () => {
    const routes = standardRoutes()
    routes.push({ path: '/web/api/websockets/token', reply: { json: { value: 'TOKEN', metaData: { endpoint: 'wss://webskt.alarm.com:8443' }, errors: [] }, headers: { 'content-type': 'application/json' } } })
    const fake = createFakeFetch(routes)
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    await expect(client.getWebSocketUrl()).resolves.toBe('wss://webskt.alarm.com:8443/?auth=TOKEN')
    expect(fake.calls.at(-1)!.headers.get('accept')).toBe('application/json')
  })

  it('never percent-encodes the base64 auth token', async () => {
    const routes = standardRoutes()
    routes.push({ path: '/web/api/websockets/token', reply: { json: { value: 'a+b/c==', metaData: { endpoint: 'wss://webskt.alarm.com:8443/' }, errors: [] }, headers: { 'content-type': 'application/json' } } })
    const fake = createFakeFetch(routes)
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    await expect(client.getWebSocketUrl()).resolves.toBe('wss://webskt.alarm.com:8443/?auth=a+b/c==')
  })
})

describe('eventStream', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.reset()
  })
  afterEach(() => vi.useRealTimers())

  function stream(getUrl = vi.fn(async () => 'wss://x/?auth=t'), extra: Partial<ConstructorParameters<typeof EventStream>[0]> = {}) {
    const s = new EventStream({ getUrl, WebSocketImpl: FakeSocket as any, random: () => 0.5, ...extra })
    const events: DeviceEvent[] = []
    const emitted: string[] = []
    s.on('event', e => events.push(e))
    for (const name of ['connected', 'reconnected', 'disconnected', 'fallback', 'authError']) {
      s.on(name, () => emitted.push(name))
    }
    return { s, events, emitted, getUrl }
  }

  async function flush() {
    await vi.advanceTimersByTimeAsync(0)
  }

  it('connects with a fresh token and emits parsed events', async () => {
    const { s, events, emitted } = stream()
    s.start()
    await flush()
    expect(FakeSocket.instances).toHaveLength(1)
    FakeSocket.instances[0].serverOpen()
    expect(emitted).toEqual(['connected'])
    expect(s.connected).toBe(true)
    FakeSocket.instances[0].serverMessage({ EventDateUtc: 'x', UnitId: 1, DeviceId: 2, EventType: 15, EventValue: 0 })
    expect(events).toEqual([{ deviceId: '1-2', eventType: 15, sensorState: SensorState.Open }])
    s.stop()
  })

  it('does not periodically close a healthy idle connection', async () => {
    const { s, getUrl } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(s.connected).toBe(true)
    expect(FakeSocket.instances[0].closed).toBe(false)
    expect(getUrl).toHaveBeenCalledTimes(1)
    s.stop()
  })

  it('allows an arm request while the reconnect token request is still pending', async () => {
    const token = Promise.withResolvers<{ json: unknown }>()
    const fake = createFakeFetch([
      ...standardRoutes(),
      { path: '/web/api/websockets/token', reply: () => token.promise },
      { method: 'GET', path: '/web/api/devices/partitions/103238342-1', reply: { json: { data: [{ id: '103238342-1', attributes: { state: PartitionState.Disarmed } }] } } },
      { method: 'POST', path: '/web/api/devices/partitions/103238342-1/armAway', reply: { json: { data: null } } },
    ])
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    const snapshot = await client.getSnapshot()
    const { s } = stream(() => client.getWebSocketUrl())
    s.start()
    await flush()
    expect(s.connected).toBe(false)
    await client.arm(snapshot.partitions[0], 'away')
    expect(fake.calls.at(-1)?.url.pathname).toMatch(/armAway$/)
    token.resolve({ json: { value: 'TOKEN', metaData: { endpoint: 'wss://x' } } })
    await flush()
    s.stop()
  })

  it('reconnects with backoff, fetches a new token each time, and emits reconnected', async () => {
    const { s, emitted, getUrl } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1008)
    expect(emitted).toEqual(['connected', 'disconnected'])
    expect(s.connected).toBe(false)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(FakeSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(getUrl).toHaveBeenCalledTimes(2)
    FakeSocket.instances[1].serverOpen()
    expect(emitted).toEqual(['connected', 'disconnected', 'connected', 'reconnected'])
    s.stop()
  })

  it('reports the downtime in milliseconds with the reconnected event', async () => {
    const { s } = stream()
    const downs: number[] = []
    s.on('reconnected', (ms: number) => downs.push(ms))
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1006)
    await vi.advanceTimersByTimeAsync(12_000)
    FakeSocket.instances[1].serverOpen()
    expect(downs).toEqual([12_000])
    s.stop()
  })

  it('doubles the delay per failed attempt, caps at 5 minutes, and emits fallback after 5 failures', async () => {
    const { s, emitted } = stream(undefined, { pollIntervalMs: 300_000 })
    s.start()
    await flush()
    const delays: number[] = []
    let last = Date.now()
    for (let i = 0; i < 7; i++) {
      FakeSocket.instances.at(-1)!.serverClose(1006)
      const before = FakeSocket.instances.length
      while (FakeSocket.instances.length === before) {
        await vi.advanceTimersByTimeAsync(1_000)
      }
      delays.push(Date.now() - last)
      last = Date.now()
    }
    expect(delays[0]).toBeGreaterThanOrEqual(5_000)
    expect(delays[1]).toBeGreaterThanOrEqual(10_000)
    expect(delays[2]).toBeGreaterThanOrEqual(20_000)
    expect(Math.max(...delays)).toBeLessThanOrEqual(301_000)
    expect(emitted.filter(e => e === 'fallback')).toHaveLength(1)
    FakeSocket.instances.at(-1)!.serverOpen()
    expect(emitted.at(-1)).toBe('connected')
    s.stop()
  })

  it('falls back on schedule even if the token request or upgrade is still pending', async () => {
    const token = Promise.withResolvers<string>()
    const { s, emitted } = stream(() => token.promise, { pollIntervalMs: 30_000 })
    s.start()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(emitted).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(emitted).toEqual(['fallback'])
    token.resolve('wss://x/')
    await flush()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(emitted).toEqual(['fallback'])
    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(emitted).toEqual(['fallback', 'connected', 'disconnected', 'fallback'])
    s.stop()
  })

  it('does not wait through ordinary backoff longer than the poll interval before falling back', async () => {
    const { s, emitted } = stream(undefined, { pollIntervalMs: 36_000 })
    s.start()
    await flush()
    for (const delay of [5000, 10_000, 20_000]) {
      FakeSocket.instances.at(-1)!.serverClose(1006)
      await vi.advanceTimersByTimeAsync(delay)
    }
    FakeSocket.instances.at(-1)!.serverClose(1006)
    expect(emitted.filter(event => event === 'fallback')).toHaveLength(1)
    s.stop()
  })

  it('summarizes socket close codes when handshake diagnostics are unavailable', async () => {
    const warn = vi.fn()
    const debug = vi.fn()
    const logger = { debug, warn, info: vi.fn(), error: vi.fn() }
    const { s, emitted } = stream(undefined, { logger, maxFailuresBeforeFallback: 2 })
    s.start()
    await flush()
    FakeSocket.instances[0].serverClose(1006)
    await vi.advanceTimersByTimeAsync(5_000)
    FakeSocket.instances[1].serverClose(1006)

    expect(emitted).toEqual(['disconnected', 'disconnected', 'fallback'])
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('failed 2 times in a row; falling back to polling until the connection recovers (close code 1006, reason abnormal closure with no close reason). Failure streak: close code 1006 x2'),
    )
    s.stop()
  })

  it('starts a new failure streak after the socket recovers', async () => {
    const warn = vi.fn()
    const logger = { debug: vi.fn(), warn, info: vi.fn(), error: vi.fn() }
    const { s } = stream(undefined, { logger, maxFailuresBeforeFallback: 1 })
    s.start()
    await flush()
    FakeSocket.instances[0].serverClose(1008)
    await vi.advanceTimersByTimeAsync(5_000)
    FakeSocket.instances[1].serverOpen()
    FakeSocket.instances[1].serverClose(1000)
    await vi.advanceTimersByTimeAsync(5_000)
    FakeSocket.instances[2].serverClose(1006)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/Failure streak: close code 1006 x1$/))
    s.stop()
  })

  it('keeps arbitrary errors and close reasons out of logs and does not carry errors over to the next socket', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    const { s } = stream(undefined, { logger, maxFailuresBeforeFallback: 2 })
    s.start()
    await flush()
    const sensitive = 'ws://example.test/?auth=sample-token sample-account'
    FakeSocket.instances[0].serverError({ message: sensitive })
    FakeSocket.instances[0].serverClose(1008, sensitive)
    await vi.advanceTimersByTimeAsync(5_000)
    FakeSocket.instances[1].serverClose(1013)

    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining(
      'close code 1008, reason policy violation with close reason present',
    ))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(
      'close code 1013, reason try again later with no close reason',
    ))
    const logs = JSON.stringify([logger.debug.mock.calls, logger.warn.mock.calls])
    for (const fragment of ['example.test', '?auth=', 'sample-token', 'sample-account']) {
      expect(logs).not.toContain(fragment)
    }
    s.stop()
  })

  it('counts a throwing websocket constructor as a safe failed attempt and then retries', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    let constructions = 0
    class ThrowingSocket extends FakeSocket {
      constructor(url: string) {
        super(url)
        if (++constructions === 1) {
          throw Object.assign(new Error('sample-token'), { code: 'ECONNRESET' })
        }
      }
    }
    const { s, getUrl } = stream(undefined, { logger, WebSocketImpl: ThrowingSocket, maxFailuresBeforeFallback: 1 })
    s.start()
    await flush()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('socket setup failed (ECONNRESET) x1'))
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sample-token')
    await vi.advanceTimersByTimeAsync(5000)
    expect(getUrl).toHaveBeenCalledTimes(2)
    FakeSocket.instances[1].serverOpen()
    expect(s.connected).toBe(true)
    s.stop()
  })

  it('reports a token request failure without reusing socket diagnostics or logging the request error', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    const getUrl = vi.fn(async () => 'ws://example.test/?auth=sample-token')
    const { s } = stream(getUrl, { logger, maxFailuresBeforeFallback: 2 })
    s.start()
    await flush()
    FakeSocket.instances[0].serverClose(1006)
    const cause = Object.assign(new Error('Request failed for sample-account'), { code: 'ETIMEDOUT' })
    getUrl.mockRejectedValueOnce(new TypeError('Request failed', { cause }))
    await vi.advanceTimersByTimeAsync(5_000)

    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('failed 2 times in a row'))
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('token request failed (ETIMEDOUT) x1'))
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sample-account')
    s.stop()
  })

  it('emits authError when the token fetch says the session expired, then keeps retrying', async () => {
    const getUrl = vi.fn(async () => {
      throw new SessionExpiredError('gone')
    })
    const { s, emitted } = stream(getUrl)
    s.start()
    await flush()
    expect(emitted).toEqual(['authError'])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(getUrl).toHaveBeenCalledTimes(2)
    s.stop()
  })

  it('reconnect() closes the current socket and reconnects immediately', async () => {
    const { s, getUrl } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    s.reconnect()
    await flush()
    expect(FakeSocket.instances[0].closed).toBe(true)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(getUrl).toHaveBeenCalledTimes(2)
    s.stop()
  })

  it('stop() closes the socket and suppresses reconnects', async () => {
    const { s } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    s.stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(FakeSocket.instances[0].closed).toBe(true)
  })
})
