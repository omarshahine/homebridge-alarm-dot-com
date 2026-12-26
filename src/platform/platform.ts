import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'

import type { FetchLike } from '../api/http.js'
import type { DeviceEvent, DeviceSnapshot, Logger, Partition, Sensor } from '../api/types.js'
import type { WebSocketConstructor } from '../api/websocket.js'
import type { PluginConfig } from './config.js'
import type { PlannedDevice } from './registry.js'

import { hostname } from 'node:os'

import { AuthStore } from '../api/auth-store.js'
import { AlarmDotComClient, describeError } from '../api/client.js'
import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError, safeRequestErrorDetail } from '../api/errors.js'
import { SensorState } from '../api/types.js'
import { EventStream, isKnownEventType } from '../api/websocket.js'
import { PLATFORM_NAME, PLUGIN_NAME, USER_AGENT } from '../settings.js'
import { parseConfig } from './config.js'
import { isInconclusiveContactState } from './mapping.js'
import { PartitionAccessory } from './partition.js'
import { planAccessories } from './registry.js'
import { SensorAccessory } from './sensor.js'

export interface PlatformDeps {
  fetch?: FetchLike
  WebSocketImpl?: WebSocketConstructor
  storagePath?: string
}

export const LOGIN_RETRY_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000]
export const UNKNOWN_DEVICE_RECONCILE_DELAY_MS = 30_000
export const SINGLE_DEVICE_REFRESH_DELAY_MS = 2_000
export const RECONCILE_AFTER_DOWNTIME_MS = 30_000
export const OPEN_CHECK_FIRST_DELAY_MS = 30_000
export const OPEN_CHECK_MAX_DELAY_MS = 30 * 60_000

type Handler = PartitionAccessory | SensorAccessory

/** When a REST read started: relative to live events, and to other REST reads. */
interface DeviceRead {
  revision: number
  order: number
}

interface PendingRefresh {
  timer: NodeJS.Timeout
  /** Requested only by status frames, so not worth a new sign-in. */
  statusOnly: boolean
}

interface OpenCheck {
  timer?: NodeJS.Timeout
  delayMs: number
  lastEventType?: number
}

export class AlarmDotComPlatform implements DynamicPlatformPlugin {
  readonly handlers = new Map<string, Handler>()
  private readonly cached = new Map<string, PlatformAccessory>()
  private readonly config?: PluginConfig
  private readonly logger: Logger
  private client?: AlarmDotComClient
  private stream?: EventStream
  private authStore?: AuthStore
  private reconcileTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout
  private pendingReconcile?: NodeJS.Timeout
  private readonly pendingRefresh = new Map<string, PendingRefresh>()
  private readonly appliedReads = new WeakMap<Handler, number>()
  private readCount = 0
  private readonly openChecks = new Map<SensorAccessory, OpenCheck>()
  private readonly loggedSkips = new Set<string>()
  private readonly loggedEventTypes = new Set<number>()
  private stopped = false

  constructor(
    private readonly log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
    private readonly deps: PlatformDeps = {},
  ) {
    this.logger = {
      debug: (m, ...a) => log.debug(m, ...a),
      info: (m, ...a) => log.info(m, ...a),
      warn: (m, ...a) => log.warn(m, ...a),
      error: (m, ...a) => log.error(m, ...a),
    }
    try {
      this.config = parseConfig(rawConfig as Record<string, unknown>)
    } catch (error) {
      log.error(describeError(error))
      return
    }
    if (this.config.logLevel !== 'debug') {
      this.logger.debug = () => {}
    }
    api.on('didFinishLaunching', () => {
      void this.start()
    })
    api.on('shutdown', () => this.shutdown())
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory)
  }

  async start(): Promise<void> {
    if (!this.config) {
      return
    }
    const config = this.config
    try {
      const storagePath = this.deps.storagePath ?? this.api.user.storagePath()
      this.authStore = new AuthStore(storagePath)
      let stored = await this.authStore.load(config.username)
      if (!stored && config.twoFactorToken) {
        stored = await this.authStore.save(config.username, { token: config.twoFactorToken, deviceName: `Homebridge (${hostname()})` })
        this.log.info('Imported the two-factor token from config into auth.json')
      }

      const client = new AlarmDotComClient({
        username: config.username,
        password: config.password,
        twoFactorToken: stored?.token,
        fetch: this.deps.fetch,
        logger: this.logger,
        userAgent: USER_AGENT,
        onTwoFactorTokenChange: (token) => {
          void this.authStore?.save(config.username, { token }).catch(err => this.log.warn(`Could not save rotated two-factor token: ${describeError(err)}`))
        },
      })
      this.client = client
      client.on('contextReloaded', () => {
        if (this.stream && !this.stream.connected) {
          this.stream.reconnect()
        }
      })
      client.on('sessionRenewed', () => this.log.info('Alarm.com session renewed'))

      const loggedIn = await this.loginWithRetry(client)
      if (!loggedIn || this.stopped) {
        return
      }
      await this.reconcile()
      client.startSessionUpkeep()

      this.stream = new EventStream({
        getUrl: () => client.getWebSocketUrl(),
        logger: this.logger,
        pollIntervalMs: config.pollIntervalSeconds * 1000,
        WebSocketImpl: this.deps.WebSocketImpl,
      })
      this.stream.on('event', (event: DeviceEvent) => this.handleEvent(event))
      this.stream.on('connected', () => this.stopPolling())
      this.stream.on('reconnected', (downMs: number) => {
        // Routine idle-drop reconnects leave a gap too short to have missed
        // anything; the periodic reconcile covers drift. Only a real outage
        // warrants an immediate full refresh.
        if (downMs >= RECONCILE_AFTER_DOWNTIME_MS) {
          this.log.info(`Live updates were down for ${Math.round(downMs / 1000)}s; refreshing all devices`)
          void this.reconcile()
        }
      })
      this.stream.on('fallback', () => this.startPolling())
      this.stream.on('authError', (error: unknown) => {
        const detail = safeRequestErrorDetail(error)
        this.log.warn(`Live updates could not authenticate because the session expired${detail ? ` (${detail})` : ''}`)
      })
      this.stream.start()

      this.reconcileTimer = setInterval(() => {
        void this.reconcile()
      }, config.reconcileIntervalMinutes * 60_000)
      this.reconcileTimer.unref()
    } catch (error) {
      this.log.error(`Alarm.com plugin failed to start: ${describeError(error)}`)
      this.setAllFault(true)
    }
  }

  shutdown(): void {
    this.stopped = true
    this.stream?.stop()
    this.client?.stopSessionUpkeep()
    this.stopPolling()
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
    }
    if (this.pendingReconcile) {
      clearTimeout(this.pendingReconcile)
    }
    for (const { timer } of this.pendingRefresh.values()) {
      clearTimeout(timer)
    }
    this.pendingRefresh.clear()
    for (const handler of this.openChecks.keys()) {
      this.stopOpenCheck(handler)
    }
  }

  async reconcile(): Promise<void> {
    if (!this.client || this.stopped) {
      return
    }
    try {
      const reads = new Map<Handler, DeviceRead>()
      const snapshot = await this.client.getSnapshot((ids) => {
        for (const id of ids) {
          const handler = this.handlers.get(id)
          if (handler) {
            reads.set(handler, this.beginRead(handler))
          }
        }
      })
      if (!this.stopped) {
        this.applySnapshot(snapshot, reads)
      }
    } catch (error) {
      this.log.error(`Could not refresh Alarm.com devices: ${describeError(error)}`)
      this.setAllFault(true)
    }
  }

  private async loginWithRetry(client: AlarmDotComClient): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) {
        return false
      }
      try {
        await client.login()
        return true
      } catch (error) {
        const remedy = this.remedyFor(error)
        if (remedy) {
          this.log.error(remedy)
          this.setAllFault(true)
          return false
        }
        const delay = LOGIN_RETRY_SCHEDULE_MS[Math.min(attempt, LOGIN_RETRY_SCHEDULE_MS.length - 1)]
        this.log.warn(`Alarm.com sign-in failed (${describeError(error)}); retrying in ${Math.round(delay / 1000)}s`)
        this.setAllFault(true)
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, delay)
          t.unref()
        })
      }
    }
  }

  private remedyFor(error: unknown): string | undefined {
    if (error instanceof InvalidCredentialsError) {
      return 'Alarm.com rejected the username or password. Update the plugin settings and restart Homebridge.'
    }
    if (error instanceof AccountLockedError) {
      return 'Alarm.com has locked this account after too many failed sign-ins. Wait a while, then restart Homebridge.'
    }
    if (error instanceof MfaSetupRequiredError) {
      return 'Alarm.com requires two-factor authentication on this account. Enable it at alarm.com, then open the plugin settings and click Sign in.'
    }
    if (error instanceof OtpRequiredError) {
      return 'Alarm.com needs a one-time verification code for this device. Open the plugin settings and click Sign in (or run: npx homebridge-alarm-dot-com login).'
    }
    return undefined
  }

  private applySnapshot(snapshot: DeviceSnapshot, reads: ReadonlyMap<Handler, DeviceRead>): void {
    if (!this.config) {
      return
    }
    const existing = new Map<string, { kind: string }>()
    for (const accessory of this.cached.values()) {
      const id = accessory.context.id as string | undefined
      const kind = accessory.context.kind as string | undefined
      if (id && kind) {
        existing.set(id, { kind })
      }
    }
    const plan = planAccessories(snapshot, existing, this.config.ignoredDevices)

    for (const skipped of plan.skipped) {
      if (!this.loggedSkips.has(skipped.id)) {
        this.log.info(`Skipping "${skipped.name}" (${skipped.id}): ${skipped.reason}`)
        this.loggedSkips.add(skipped.id)
      }
    }
    const toRemove = [...plan.remove, ...plan.recreate.map(d => d.id)]
      .map(id => this.accessoryFor(id))
      .filter((a): a is PlatformAccessory => a !== undefined)
    if (toRemove.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove)
      for (const accessory of toRemove) {
        this.cached.delete(accessory.UUID)
        const id = accessory.context.id as string
        const handler = this.handlers.get(id)
        if (handler instanceof SensorAccessory) {
          this.stopOpenCheck(handler)
        }
        this.handlers.delete(id)
      }
    }

    const created: PlatformAccessory[] = []
    const PlatformAccessoryCtor = this.api.platformAccessory
    for (const device of [...plan.add, ...plan.recreate]) {
      const accessory = new PlatformAccessoryCtor(device.name, this.uuidFor(device.id))
      this.attachHandler(accessory, device)
      this.cached.set(accessory.UUID, accessory)
      created.push(accessory)
    }
    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created)
      this.log.info(`Added ${created.length} accessor${created.length === 1 ? 'y' : 'ies'}`)
    }

    for (const device of plan.keep) {
      const handler = this.handlers.get(device.id)
      if (handler) {
        this.applyRead(handler, device.device, reads.get(handler))
      } else {
        const accessory = this.accessoryFor(device.id)
        if (accessory) {
          this.attachHandler(accessory, device)
        }
      }
    }
  }

  private attachHandler(accessory: PlatformAccessory, device: PlannedDevice): void {
    const context = { hap: this.api.hap, log: this.logger }
    const handler = device.kind === 'partition'
      ? new PartitionAccessory({ ...context, client: this.client!, armingModes: this.config!.armingModes }, accessory, device.device as never)
      : new SensorAccessory(context, accessory, device.device as never, device.kind)
    this.handlers.set(device.id, handler)
    this.syncOpenCheck(handler)
  }

  private handleEvent(event: DeviceEvent): void {
    const handler = this.handlers.get(event.deviceId)
    if (event.eventType === undefined) {
      // Status frames can come from any device on the account. Only refresh devices
      // we expose, and not motion sensors, which change too often to read each time.
      if (handler && !(handler instanceof SensorAccessory && handler.kind === 'motion')) {
        this.scheduleRefresh(handler, true)
      }
      return
    }
    if (!isKnownEventType(event.eventType) && !this.loggedEventTypes.has(event.eventType)) {
      this.loggedEventTypes.add(event.eventType)
      this.log.info(`Alarm.com sent an unknown event code: ${event.eventType}`)
    }
    if (!handler) {
      this.logger.debug(`Event ${event.eventType} for unknown device ${event.deviceId}; scheduling a full refresh`)
      this.scheduleReconcile(UNKNOWN_DEVICE_RECONCILE_DELAY_MS)
      return
    }
    if (handler instanceof SensorAccessory && handler.sensorKind === 'water') {
      // Water sensors have no confirmed event codes; any frame triggers a single-device REST fetch.
      this.scheduleRefresh(handler)
      return
    }
    const carriesState = event.partitionState !== undefined || event.alarm !== undefined || event.sensorState !== undefined || event.bypassed !== undefined || event.tampered
    if (carriesState) {
      handler.applyEvent(event)
    } else {
      this.scheduleRefresh(handler)
    }
    if (handler instanceof SensorAccessory && handler.kind === 'contact') {
      if (event.sensorState === SensorState.Open) {
        this.startOpenCheck(handler)
      } else if (event.sensorState !== undefined) {
        this.stopOpenCheck(handler)
      }
      const check = this.openChecks.get(handler)
      if (check) {
        check.lastEventType = event.eventType
      }
    }
  }

  /**
   * A close event can get lost, so read an open contact by REST until it closes.
   * The pause doubles after each read to keep the number of requests small.
   */
  private startOpenCheck(handler: SensorAccessory): void {
    this.stopOpenCheck(handler)
    const check: OpenCheck = { delayMs: OPEN_CHECK_FIRST_DELAY_MS }
    this.openChecks.set(handler, check)
    this.scheduleOpenCheck(handler, check)
  }

  /** After a REST update: check an open contact, and stop when it is not open. */
  private syncOpenCheck(handler: Handler): void {
    if (!(handler instanceof SensorAccessory) || handler.kind !== 'contact') {
      return
    }
    if (handler.sensor.state !== SensorState.Open) {
      this.stopOpenCheck(handler)
    } else if (!this.openChecks.has(handler)) {
      this.startOpenCheck(handler)
    }
  }

  private stopOpenCheck(handler: SensorAccessory): void {
    clearTimeout(this.openChecks.get(handler)?.timer)
    this.openChecks.delete(handler)
  }

  private scheduleOpenCheck(handler: SensorAccessory, check: OpenCheck): void {
    check.timer = setTimeout(() => {
      void this.runOpenCheck(handler, check)
    }, check.delayMs)
    check.timer.unref()
  }

  private async runOpenCheck(handler: SensorAccessory, check: OpenCheck): Promise<void> {
    // A full refresh may have closed or replaced the sensor in the meantime.
    if (!this.client || this.handlers.get(handler.id) !== handler || handler.sensor.state !== SensorState.Open) {
      this.stopOpenCheck(handler)
      return
    }
    // Polling already reads every device. Checks never sign in, so they cannot lock the
    // account; keep-alive and the full refresh renew the session.
    if (this.pollTimer || !this.client.isLoggedIn) {
      this.scheduleOpenCheck(handler, check)
      return
    }
    try {
      let read: DeviceRead | undefined
      const sensor = await this.client.getSensor(handler.id, handler.sensorKind, () => {
        read = this.beginRead(handler)
      }, false)
      // A newer event, a shutdown, or a removed device makes this read obsolete.
      if (this.openChecks.get(handler) !== check || this.handlers.get(handler.id) !== handler) {
        return
      }
      const confirmsClose = sensor.state !== SensorState.Open && !isInconclusiveContactState(sensor.state)
      if (this.applyRead(handler, sensor, read, !confirmsClose) && confirmsClose) {
        this.log.info(`Corrected a contact sensor that closed without a usable live event (last event code: ${check.lastEventType ?? 'none'})`)
        return
      }
    } catch (error) {
      this.logger.debug(`Could not check an open contact sensor: ${describeError(error)}`)
      if (this.openChecks.get(handler) !== check) {
        return
      }
    }
    check.delayMs = Math.min(check.delayMs * 2, OPEN_CHECK_MAX_DELAY_MS)
    this.scheduleOpenCheck(handler, check)
  }

  private beginRead(handler: Handler): DeviceRead {
    return { revision: handler.liveRevision, order: ++this.readCount }
  }

  /** False when a read that started later was already accepted. */
  private acceptRead(handler: Handler, read?: DeviceRead): boolean {
    const order = read?.order ?? 0
    if (order < (this.appliedReads.get(handler) ?? 0)) {
      return false
    }
    this.appliedReads.set(handler, order)
    return true
  }

  /** REST has no tamper field, so a read that proves nothing about tamper must keep it. */
  private applyRead(handler: Handler, device: unknown, read?: DeviceRead, keepTamper = false): boolean {
    if (!this.acceptRead(handler, read)) {
      return false
    }
    if (handler instanceof SensorAccessory) {
      handler.update(device as Sensor, read?.revision ?? 0, keepTamper)
    } else {
      handler.update(device as Partition, read?.revision ?? 0)
    }
    this.syncOpenCheck(handler)
    return true
  }

  private scheduleRefresh(handler: Handler, statusOnly = false): void {
    const pending = this.pendingRefresh.get(handler.id)
    if (pending) {
      pending.statusOnly &&= statusOnly
      return
    }
    const timer = setTimeout(async () => {
      const statusOnly = this.pendingRefresh.get(handler.id)?.statusOnly
      this.pendingRefresh.delete(handler.id)
      // A status frame is not worth a sign-in; leave that to keep-alive and the full refresh.
      if (!this.client || (statusOnly && !this.client.isLoggedIn)) {
        return
      }
      try {
        let read: DeviceRead | undefined
        const onReadStart = () => {
          read = this.beginRead(handler)
        }
        const device = handler instanceof PartitionAccessory
          ? await this.client.getPartition(handler.id, onReadStart, !statusOnly)
          : await this.client.getSensor(handler.id, handler.sensorKind, onReadStart, !statusOnly)
        if (!this.stopped && this.handlers.get(handler.id) === handler) {
          this.applyRead(handler, device, read, statusOnly)
        }
      } catch (error) {
        this.log.warn(`Could not refresh ${handler.id}: ${describeError(error)}`)
      }
    }, SINGLE_DEVICE_REFRESH_DELAY_MS)
    timer.unref()
    this.pendingRefresh.set(handler.id, { timer, statusOnly })
  }

  private scheduleReconcile(delayMs: number): void {
    if (this.pendingReconcile) {
      return
    }
    this.pendingReconcile = setTimeout(() => {
      this.pendingReconcile = undefined
      void this.reconcile()
    }, delayMs)
    this.pendingReconcile.unref()
  }

  private startPolling(): void {
    if (this.pollTimer || !this.config) {
      return
    }
    this.log.warn(`Polling Alarm.com every ${this.config.pollIntervalSeconds}s until live updates recover`)
    this.pollTimer = setInterval(() => {
      void this.reconcile()
    }, this.config.pollIntervalSeconds * 1000)
    this.pollTimer.unref()
    void this.reconcile()
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private setAllFault(on: boolean): void {
    for (const handler of this.handlers.values()) {
      handler.setFault(on)
    }
  }

  private uuidFor(id: string): string {
    return this.api.hap.uuid.generate(`alarm-dot-com:${id}`)
  }

  private accessoryFor(id: string): PlatformAccessory | undefined {
    return this.cached.get(this.uuidFor(id))
  }
}
