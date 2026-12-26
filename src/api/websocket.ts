import type { DeviceEvent, Logger } from './types.js'
import type { HandshakeDetails } from './websocket-transport.js'

import { EventEmitter } from 'node:events'

import { safeRequestErrorDetail, SessionExpiredError } from './errors.js'
import { PartitionState, SensorState, silentLogger } from './types.js'
import { createWebSocket } from './websocket-transport.js'

export interface WebSocketLike {
  readyState: number
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void) => void
  close: () => void
}

export type WebSocketConstructor = new (url: string) => WebSocketLike

export interface EventStreamOptions {
  getUrl: () => Promise<string>
  logger?: Logger
  WebSocketImpl?: WebSocketConstructor
  random?: () => number
  maxFailuresBeforeFallback?: number
  pollIntervalMs?: number
}

const PARTITION_EVENTS: Record<number, PartitionState> = {
  8: PartitionState.Disarmed,
  9: PartitionState.ArmedStay,
  10: PartitionState.ArmedAway,
  113: PartitionState.ArmedNight,
}

const ALARM_EVENTS: Record<number, DeviceEvent['alarm']> = {
  1: 'triggered',
  62: 'pending',
  238: 'cancelled',
}

const SENSOR_EVENTS: Record<number, SensorState> = {
  0: SensorState.Closed,
  15: SensorState.Open,
}

const BYPASS_EVENTS: Record<number, boolean> = { 13: true, 35: false }
const TAMPER_EVENT = 7

/**
 * Documented codes that do not give a reliable final state: opened-then-closed,
 * door left open, and door closed after being left open. They need a REST read.
 */
const STATELESS_EVENTS: ReadonlySet<number> = new Set([100, 101, 103])

const CLOSE_CATEGORIES = new Map([
  [1000, 'normal closure'],
  [1001, 'going away'],
  [1002, 'protocol error'],
  [1005, 'no status received'],
  [1006, 'abnormal closure'],
  [1008, 'policy violation'],
  [1011, 'server error'],
  [1012, 'service restart'],
  [1013, 'try again later'],
  [1015, 'TLS failure'],
])

export const MIN_RECONNECT_MS = 5_000
export const MAX_RECONNECT_MS = 300_000

export function isKnownEventType(eventType: number): boolean {
  return eventType in PARTITION_EVENTS || eventType in ALARM_EVENTS || eventType in SENSOR_EVENTS
    || eventType in BYPASS_EVENTS || eventType === TAMPER_EVENT || STATELESS_EVENTS.has(eventType)
}

/** Turn a raw websocket frame into a DeviceEvent, or undefined for frames we ignore. */
export function parseFrame(raw: string): DeviceEvent | undefined {
  let frame: Record<string, unknown>
  try {
    frame = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!frame || typeof frame !== 'object' || frame.UnitId === undefined || frame.DeviceId === undefined) {
    return undefined
  }
  const deviceId = `${frame.UnitId}-${frame.DeviceId}`
  if (typeof frame.EventType !== 'number') {
    // Status frames have NewState instead of EventType. The meaning of NewState
    // per device type is unconfirmed, so report only that the device changed.
    return frame.NewState === undefined ? undefined : { deviceId }
  }
  const eventType = frame.EventType
  const event: DeviceEvent = { deviceId, eventType }
  if (eventType in PARTITION_EVENTS) {
    event.partitionState = PARTITION_EVENTS[eventType]
  } else if (eventType in ALARM_EVENTS) {
    event.alarm = ALARM_EVENTS[eventType]
  } else if (eventType in SENSOR_EVENTS) {
    event.sensorState = SENSOR_EVENTS[eventType]
  } else if (eventType in BYPASS_EVENTS) {
    event.bypassed = BYPASS_EVENTS[eventType]
  } else if (eventType === TAMPER_EVENT) {
    event.tampered = true
  }
  return event
}

export class EventStream extends EventEmitter {
  private readonly options: EventStreamOptions
  private readonly logger: Logger
  private readonly random: () => number
  private readonly maxFailures: number
  private readonly pollIntervalMs: number
  private socket?: WebSocketLike
  private attempt?: AbortController
  private disposeHandshake?: () => void
  private timer?: NodeJS.Timeout
  private outageTimer?: NodeJS.Timeout
  private reconnectNotBefore = 0
  private attemptIndex = 0
  private stopped = true
  private opened = false
  private everConnected = false
  private lastDisconnectAt?: number
  private failures = 0
  private readonly failureKinds = new Map<string, number>()
  private fallbackAnnounced = false
  private reconnectImmediately = false

  constructor(options: EventStreamOptions) {
    super()
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.random = options.random ?? Math.random
    this.maxFailures = options.maxFailuresBeforeFallback ?? 5
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000
  }

  get connected(): boolean {
    return this.opened
  }

  start(): void {
    if (!this.stopped) {
      return
    }
    this.stopped = false
    this.watchOutage()
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.clearOutageTimer()
    this.fallbackAnnounced = false
    this.reconnectImmediately = false
    const socket = this.socket
    this.socket = undefined
    this.attempt?.abort()
    this.attempt = undefined
    this.disposeHandshake?.()
    this.disposeHandshake = undefined
    socket?.close()
    this.opened = false
  }

  /** Drop the current socket and reconnect right away with a fresh token. */
  reconnect(): void {
    if (this.stopped || Date.now() < this.reconnectNotBefore) {
      return
    }
    this.clearTimer()
    if (this.socket) {
      this.reconnectImmediately = true
      this.socket.close()
    } else {
      void this.connect()
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.attempt) {
      return
    }
    if (Date.now() < this.reconnectNotBefore) {
      this.scheduleReconnect('waiting to retry the websocket upgrade', this.reconnectNotBefore)
      return
    }
    const attempt = new AbortController()
    this.attempt = attempt
    let url: string
    try {
      url = await this.options.getUrl()
    } catch (error) {
      if (attempt.signal.aborted) {
        return
      }
      this.attempt = undefined
      const detail = safeRequestErrorDetail(error)
      const diagnostic = detail ? `token request failed (${detail})` : 'token request failed'
      this.recordFailure(diagnostic)
      if (error instanceof SessionExpiredError) {
        this.emit('authError', error)
      } else {
        this.logger.warn(`Alarm.com websocket ${diagnostic}`)
      }
      this.scheduleReconnect(diagnostic)
      return
    }
    if (attempt.signal.aborted) {
      return
    }
    let socket: WebSocketLike
    let details: HandshakeDetails = {}
    try {
      if (this.options.WebSocketImpl) {
        socket = new this.options.WebSocketImpl(url)
      } else {
        const handshake = createWebSocket(url, attempt.signal, this.attemptIndex++)
        socket = handshake.socket
        details = handshake.details
        this.disposeHandshake = handshake.dispose
      }
    } catch (error) {
      this.attempt = undefined
      const detail = safeRequestErrorDetail(error)
      const diagnostic = detail ? `socket setup failed (${detail})` : 'socket setup failed'
      this.recordFailure(diagnostic)
      this.scheduleReconnect(diagnostic)
      return
    }
    this.socket = socket
    this.opened = false

    socket.addEventListener('open', () => {
      if (this.socket !== socket || this.stopped) {
        return
      }
      this.opened = true
      this.clearOutageTimer()
      this.failures = 0
      this.failureKinds.clear()
      this.fallbackAnnounced = false
      const isReconnect = this.everConnected
      this.everConnected = true
      if (isReconnect) {
        // Alarm.com drops idle sockets every few minutes; routine reconnects
        // are normal operation and stay out of the info log.
        const downMs = this.lastDisconnectAt ? Date.now() - this.lastDisconnectAt : 0
        this.logger.debug(`Alarm.com live updates reconnected after ${Math.round(downMs / 1000)}s`)
        this.emit('connected')
        this.emit('reconnected', downMs)
      } else {
        this.logger.info('Alarm.com live updates connected')
        this.emit('connected')
      }
    })
    socket.addEventListener('message', (event: { data: unknown }) => {
      if (this.socket !== socket || this.stopped) {
        return
      }
      const parsed = parseFrame(String(event.data))
      if (parsed) {
        this.emit('event', parsed)
      }
    })
    socket.addEventListener('close', (event: { code?: number, reason?: string }) => {
      if (this.socket !== socket) {
        return
      }
      this.socket = undefined
      this.attempt = undefined
      attempt.abort()
      this.disposeHandshake?.()
      this.disposeHandshake = undefined
      const wasOpen = this.opened
      this.opened = false
      if (wasOpen) {
        this.lastDisconnectAt = Date.now()
      }
      if (this.stopped) {
        return
      }
      this.watchOutage()
      const code = event.code ?? 0
      const category = CLOSE_CATEGORIES.get(code) ?? 'unknown'
      const reason = event.reason ? 'with close reason present' : 'with no close reason'
      const loggedCode = Number.isInteger(event.code) ? event.code : 'unavailable'
      const { status, retryAfter, errorCode } = details
      const http = !wasOpen && status !== undefined ? `HTTP ${status}` : undefined
      const closeDetails = [`close code ${loggedCode}, reason ${category} ${reason}`]
      if (http) {
        closeDetails.push(http)
      }
      if (!wasOpen && errorCode) {
        closeDetails.push(errorCode)
      }
      if (http && retryAfter !== undefined) {
        closeDetails.push(`Retry-After ${retryAfter}s`)
      }
      if (!wasOpen) {
        this.recordFailure(errorCode ?? http ?? `close code ${loggedCode}`)
      }
      const throttled = !wasOpen && (status === 403 || status === 429)
      const backoff = this.reconnectDelay()
      const delay = throttled ? Math.min(MAX_RECONNECT_MS, Math.max(backoff, (retryAfter ?? 0) * 1000)) : backoff
      const deadline = Date.now() + delay
      if (throttled) {
        this.reconnectNotBefore = deadline
      }
      const diagnostic = closeDetails.join(', ')
      this.logger.debug(`Alarm.com websocket closed ${wasOpen ? 'after' : 'before'} opening (${diagnostic})`)
      this.emit('disconnected', code)
      const reconnectImmediately = this.reconnectImmediately
      this.reconnectImmediately = false
      if (reconnectImmediately && !throttled) {
        void this.connect()
        return
      }
      this.scheduleReconnect(diagnostic, deadline, delay > backoff)
    })
  }

  private recordFailure(kind: string): void {
    this.failures++
    if (!this.fallbackAnnounced) {
      this.failureKinds.set(kind, (this.failureKinds.get(kind) ?? 0) + 1)
    }
  }

  private scheduleReconnect(diagnostic: string, deadline = Date.now() + this.reconnectDelay(), extendedHold = false): void {
    if (this.stopped) {
      return
    }
    if (this.failures >= this.maxFailures || extendedHold || deadline - Date.now() > this.pollIntervalMs) {
      this.announceFallback(diagnostic)
    }
    if (!this.stopped) {
      this.scheduleAt(deadline)
    }
  }

  private watchOutage(): void {
    if (this.outageTimer || this.fallbackAnnounced) {
      return
    }
    this.outageTimer = setTimeout(() => {
      this.announceFallback('websocket unavailable for a polling interval')
    }, Math.min(this.pollIntervalMs, 2_147_483_647))
    this.outageTimer.unref()
  }

  private announceFallback(diagnostic: string): void {
    if (this.stopped || this.opened || this.fallbackAnnounced) {
      return
    }
    this.fallbackAnnounced = true
    this.clearOutageTimer()
    const summary = Array.from(this.failureKinds, ([kind, count]) => `${kind} x${count}`).join(', ')
    const failure = this.failures > 1 ? `failed ${this.failures} times in a row` : 'are unavailable'
    const streak = summary ? ` Failure streak: ${summary}` : ''
    this.logger.warn(`Alarm.com live updates ${failure}; falling back to polling until the connection recovers (${diagnostic}).${streak}`)
    this.emit('fallback')
  }

  private clearOutageTimer(): void {
    clearTimeout(this.outageTimer)
    this.outageTimer = undefined
  }

  private reconnectDelay(): number {
    const exponent = Math.min(Math.max(this.failures - 1, 0), 6)
    const base = Math.min(MIN_RECONNECT_MS * 2 ** exponent, MAX_RECONNECT_MS)
    return Math.min(MAX_RECONNECT_MS, Math.round(base * (0.75 + this.random() * 0.5)))
  }

  private scheduleAt(deadline: number): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (Date.now() < deadline) {
        this.scheduleAt(deadline)
      } else {
        void this.connect()
      }
    }, Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647))
    this.timer.unref()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}
