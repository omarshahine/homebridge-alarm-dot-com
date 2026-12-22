import type { DeviceEvent, Logger } from './types.js'

import { EventEmitter } from 'node:events'

import { safeRequestErrorDetail, SessionExpiredError } from './errors.js'
import { PartitionState, SensorState, silentLogger } from './types.js'
import { observeWebSocketHandshake } from './websocket-diagnostics.js'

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

/** Turn a raw websocket frame into a DeviceEvent, or undefined for frames we ignore. */
export function parseFrame(raw: string): DeviceEvent | undefined {
  let frame: Record<string, unknown>
  try {
    frame = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!frame || typeof frame !== 'object' || typeof frame.EventType !== 'number') {
    return undefined
  }
  if (frame.UnitId === undefined || frame.DeviceId === undefined) {
    return undefined
  }
  const eventType = frame.EventType
  const event: DeviceEvent = { deviceId: `${frame.UnitId}-${frame.DeviceId}`, eventType }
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
  private socket?: WebSocketLike
  private stopHandshakeDiagnostics?: () => void
  private timer?: NodeJS.Timeout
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
  }

  get connected(): boolean {
    return this.opened
  }

  start(): void {
    if (!this.stopped) {
      return
    }
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.stopHandshakeDiagnostics?.()
    this.stopHandshakeDiagnostics = undefined
    this.socket?.close()
    this.socket = undefined
    this.opened = false
  }

  /** Drop the current socket and reconnect right away with a fresh token. */
  reconnect(): void {
    if (this.stopped) {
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
    if (this.stopped) {
      return
    }
    let url: string
    try {
      url = await this.options.getUrl()
    } catch (error) {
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
    if (this.stopped) {
      return
    }
    const Impl = this.options.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketConstructor)
    this.stopHandshakeDiagnostics?.()
    const handshake = observeWebSocketHandshake(() => new Impl(url))
    this.stopHandshakeDiagnostics = handshake.stop
    const { socket } = handshake
    this.socket = socket
    this.opened = false

    socket.addEventListener('open', () => {
      handshake.stop()
      if (this.socket !== socket || this.stopped) {
        return
      }
      this.stopHandshakeDiagnostics = undefined
      this.opened = true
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
      const parsed = parseFrame(String(event.data))
      if (parsed) {
        this.emit('event', parsed)
      }
    })
    socket.addEventListener('close', (event: { code?: number, reason?: string }) => {
      handshake.stop()
      if (this.socket !== socket) {
        return
      }
      this.socket = undefined
      this.stopHandshakeDiagnostics = undefined
      const wasOpen = this.opened
      this.opened = false
      if (wasOpen) {
        this.lastDisconnectAt = Date.now()
      }
      if (this.stopped) {
        return
      }
      const code = event.code ?? 0
      const category = CLOSE_CATEGORIES.get(code) ?? 'unknown'
      const reason = event.reason ? 'with close reason present' : 'with no close reason'
      const loggedCode = Number.isInteger(event.code) ? event.code : 'unavailable'
      const { status, retryAfter, errorCode } = handshake.details()
      const http = !wasOpen && status !== undefined ? `HTTP ${status}` : undefined
      const details = [`close code ${loggedCode}, reason ${category} ${reason}`]
      if (http) {
        details.push(http)
      }
      if (errorCode) {
        details.push(errorCode)
      }
      if (http && retryAfter !== undefined) {
        details.push(`Retry-After ${retryAfter}s`)
      }
      if (!wasOpen) {
        this.recordFailure(errorCode ?? http ?? `close code ${loggedCode}`)
      }
      const diagnostic = details.join(', ')
      this.logger.debug(`Alarm.com websocket closed ${wasOpen ? 'after' : 'before'} opening (${diagnostic})`)
      this.emit('disconnected', code)
      if (this.reconnectImmediately) {
        this.reconnectImmediately = false
        void this.connect()
        return
      }
      this.scheduleReconnect(diagnostic)
    })
  }

  private recordFailure(kind: string): void {
    this.failures++
    if (!this.fallbackAnnounced) {
      this.failureKinds.set(kind, (this.failureKinds.get(kind) ?? 0) + 1)
    }
  }

  private scheduleReconnect(diagnostic: string): void {
    if (this.stopped) {
      return
    }
    if (this.failures >= this.maxFailures && !this.fallbackAnnounced) {
      this.fallbackAnnounced = true
      const summary = Array.from(this.failureKinds, ([kind, count]) => `${kind} x${count}`).join(', ')
      this.logger.warn(`Alarm.com live updates failed ${this.failures} times in a row; falling back to polling until the connection recovers (${diagnostic}). Failure streak: ${summary}`)
      this.emit('fallback')
    }
    const exponent = Math.min(Math.max(this.failures - 1, 0), 6)
    const base = Math.min(MIN_RECONNECT_MS * 2 ** exponent, MAX_RECONNECT_MS)
    const delay = Math.round(base * (0.75 + this.random() * 0.5))
    this.clearTimer()
    this.timer = setTimeout(() => {
      void this.connect()
    }, delay)
    this.timer.unref()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}
