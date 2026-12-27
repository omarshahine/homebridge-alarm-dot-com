import type { Service } from 'homebridge'

import type { AlarmDotComClient } from '../api/client.js'
import type { ArmMode, DeviceEvent, Partition } from '../api/types.js'
import type { AccessoryContext, AccessoryLike } from './accessory-types.js'
import type { ArmingModeConfig } from './config.js'

import { describeError } from '../api/client.js'
import { UnconfirmedCommandError } from '../api/errors.js'
import { PartitionState } from '../api/types.js'
import { PLUGIN_VERSION } from '../settings.js'
import { HAP_SECURITY, partitionCurrentState, partitionTargetState, targetToArmMode, validTargetStates } from './mapping.js'

export interface PartitionDeps extends AccessoryContext {
  client: Pick<AlarmDotComClient, 'arm' | 'disarm' | 'getPartition'>
  armingModes: Record<ArmMode, ArmingModeConfig>
}

export const PENDING_TARGET_TTL_MS = 60_000

export class PartitionAccessory {
  readonly kind = 'partition' as const
  readonly id: string
  private readonly service: Service
  private current: Partition
  private pendingTarget?: { value: number, since?: number }
  private lastKnownCurrent?: number
  private lastKnownTarget?: number
  private fallbackTarget?: number
  private commandQueue = Promise.resolve()
  private commandSequence = 0
  /** Counts read starts and live events, so that any two of them have a known order. */
  private revision = 0
  private appliedReadRevision = 0
  private stateRevision = 0
  private alarmRevision = 0

  constructor(private readonly deps: PartitionDeps, private readonly accessory: AccessoryLike, partition: Partition) {
    this.id = partition.id
    this.current = partition
    const { Service, Characteristic } = deps.hap

    accessory.context.id = partition.id
    accessory.context.kind = this.kind
    accessory.context.name = partition.name

    const info = accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation)
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Alarm.com')
      .setCharacteristic(Characteristic.Model, 'Security Panel')
      .setCharacteristic(Characteristic.SerialNumber, partition.id)
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION)

    this.service = accessory.getService(Service.SecuritySystem) ?? accessory.addService(Service.SecuritySystem, partition.name)
    this.service.setCharacteristic(Characteristic.Name, partition.name)
    const target = this.service.getCharacteristic(Characteristic.SecuritySystemTargetState)
    target.setProps({ validValues: validTargetStates(partition) })
      .onSet(value => this.setTargetState(Number(value), Number(target.value)))

    this.apply(partition)
  }

  get partition(): Partition {
    return this.current
  }

  /** Take this once at the start of each REST read. Each access returns a new, higher number. */
  get liveRevision(): number {
    return ++this.revision
  }

  /**
   * Apply a REST read. A read that started before the last applied read is ignored, and
   * fields that a live event changed after the read started are kept.
   * Revision 0 means that the read started before this accessory existed.
   */
  update(partition: Partition, readRevision = this.liveRevision): void {
    if (readRevision < this.appliedReadRevision) {
      return
    }
    this.appliedReadRevision = readRevision
    // The read that created this accessory can be newer than one with revision 0.
    // Their order is not known, so do not let the latter disarm or clear an alarm.
    const orderUnknown = readRevision === 0
    const keepState = this.stateRevision > readRevision || (orderUnknown && partition.state === PartitionState.Disarmed)
    const keepAlarm = this.alarmRevision > readRevision || (orderUnknown && !partition.hasActiveAlarm)
    this.apply({
      ...partition,
      state: keepState ? this.current.state : partition.state,
      desiredState: keepState ? this.current.desiredState : partition.desiredState,
      hasActiveAlarm: keepAlarm ? this.current.hasActiveAlarm : partition.hasActiveAlarm,
    })
  }

  private apply(partition: Partition): void {
    const { Characteristic } = this.deps.hap
    this.current = partition
    this.service.getCharacteristic(Characteristic.SecuritySystemTargetState).setProps({ validValues: validTargetStates(partition) })

    const current = partitionCurrentState(partition)
    if (current !== undefined) {
      this.lastKnownCurrent = current
      this.service.updateCharacteristic(Characteristic.SecuritySystemCurrentState, current)
    }
    const confirmed = partitionTargetState(partition.state)
    this.lastKnownTarget = confirmed ?? this.lastKnownTarget
    if (confirmed !== undefined) {
      this.fallbackTarget = undefined
    }
    if (this.pendingTarget) {
      const expired = this.pendingTarget.since !== undefined && Date.now() - this.pendingTarget.since > PENDING_TARGET_TTL_MS
      if ((this.pendingTarget.since !== undefined && confirmed === this.pendingTarget.value) || expired) {
        this.pendingTarget = undefined
      }
    }
    const target = this.pendingTarget?.value ?? this.lastKnownTarget ?? this.fallbackTarget
    if (target !== undefined) {
      this.service.updateCharacteristic(Characteristic.SecuritySystemTargetState, target)
    }
    this.setFault(current === undefined || partition.needsClearIssuesPrompt || partition.isMalfunctioning)
  }

  applyEvent(event: DeviceEvent): void {
    if (event.partitionState !== undefined) {
      this.stateRevision = ++this.revision
      this.alarmRevision = this.stateRevision
      this.apply({ ...this.current, state: event.partitionState, desiredState: event.partitionState, hasActiveAlarm: false })
      return
    }
    if (event.alarm === 'triggered' || event.alarm === 'cancelled') {
      this.alarmRevision = ++this.revision
      this.apply({ ...this.current, hasActiveAlarm: event.alarm === 'triggered' })
    } else if (event.alarm === 'pending') {
      this.deps.log.info(`"${this.current.name}": alarm pending`)
    }
  }

  setFault(on: boolean): void {
    const { Characteristic } = this.deps.hap
    this.service.updateCharacteristic(Characteristic.StatusFault, on ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT)
  }

  async setTargetState(value: number, previousTarget = Number(this.service.getCharacteristic(this.deps.hap.Characteristic.SecuritySystemTargetState).value)): Promise<void> {
    const { hap, log, client, armingModes } = this.deps
    const mode = targetToArmMode(value)
    if (!mode) {
      throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    const sequence = ++this.commandSequence
    if (!this.pendingTarget && this.lastKnownTarget === undefined) {
      this.fallbackTarget ??= previousTarget
    }
    this.pendingTarget = { value }
    this.service.updateCharacteristic(hap.Characteristic.SecuritySystemTargetState, value)

    // Yield to HAP so it can acknowledge and cache the write before even an
    // immediate command failure restores the pre-write target. Keep commands
    // ordered so a slow arm request cannot overtake a later disarm request.
    this.commandQueue = this.commandQueue
      .then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(async () => {
        try {
          if (sequence === this.commandSequence && this.pendingTarget?.value === value) {
            this.pendingTarget.since = Date.now()
          }
          if (mode === 'disarm') {
            await client.disarm(this.current.id)
          } else {
            await client.arm(this.current, mode, armingModes[mode])
          }
          if (sequence !== this.commandSequence || this.pendingTarget?.value !== value) {
            return
          }
          if (value === HAP_SECURITY.DISARMED && this.lastKnownCurrent === HAP_SECURITY.ALARM_TRIGGERED) {
            this.current = { ...this.current, hasActiveAlarm: false }
            const current = partitionCurrentState(this.current)
            if (current !== undefined) {
              this.lastKnownCurrent = current
              this.service.updateCharacteristic(hap.Characteristic.SecuritySystemCurrentState, current)
            }
          }
        } catch (error) {
          const action = mode === 'disarm' ? 'disarm' : `arm (${mode})`
          if (error instanceof UnconfirmedCommandError || (error instanceof Error && error.name === 'TimeoutError')) {
            log.warn(`Unconfirmed ${action} "${this.current.name}": ${describeError(error)}; refreshing panel state without resending`)
            if (sequence === this.commandSequence) {
              this.pendingTarget = undefined
              this.setFault(true)
            }
            let revision: number | undefined
            void client.getPartition(this.current.id, () => {
              revision = this.liveRevision
            })
              .then(partition => this.update(partition, revision))
              .catch(error => log.warn(`Could not refresh "${this.current.name}" after unconfirmed command: ${describeError(error)}`))
            return
          }
          log.error(`Failed to ${action} "${this.current.name}": ${describeError(error)}`)
          if (sequence === this.commandSequence) {
            if (this.pendingTarget?.value === value) {
              this.pendingTarget = undefined
              const rollbackTarget = this.lastKnownTarget ?? this.fallbackTarget ?? previousTarget
              this.service.updateCharacteristic(hap.Characteristic.SecuritySystemTargetState, rollbackTarget)
            }
            this.setFault(true)
          }
        }
      })
  }
}
