import type { ArmMode, Partition, Sensor } from '../api/types.js'

import { PartitionState, SensorDeviceType, SensorState } from '../api/types.js'

/** HAP SecuritySystemCurrentState / TargetState values (fixed by the HAP spec). */
export const HAP_SECURITY = {
  STAY_ARM: 0,
  AWAY_ARM: 1,
  NIGHT_ARM: 2,
  DISARMED: 3,
  ALARM_TRIGGERED: 4,
} as const

export type SensorServiceKind = 'contact' | 'motion' | 'smoke' | 'co' | 'leak'

export const SKIPPED_DEVICE_TYPES: ReadonlySet<number> = new Set([
  SensorDeviceType.PanicButton,
  SensorDeviceType.FixedPanic,
  SensorDeviceType.Siren,
  SensorDeviceType.PanelImageSensor,
  SensorDeviceType.MobilePhone,
])

const STATE_TO_TARGET: Partial<Record<PartitionState, number>> = {
  [PartitionState.Disarmed]: HAP_SECURITY.DISARMED,
  [PartitionState.ArmedStay]: HAP_SECURITY.STAY_ARM,
  [PartitionState.ArmedAway]: HAP_SECURITY.AWAY_ARM,
  [PartitionState.ArmedNight]: HAP_SECURITY.NIGHT_ARM,
}

export function partitionTargetState(state: PartitionState): number | undefined {
  return STATE_TO_TARGET[state]
}

export function partitionCurrentState(p: Pick<Partition, 'state' | 'hasActiveAlarm'>): number | undefined {
  if (p.hasActiveAlarm) {
    return HAP_SECURITY.ALARM_TRIGGERED
  }
  return partitionTargetState(p.state)
}

export function validTargetStates(p: Pick<Partition, 'supportsNightArming'>): number[] {
  const values: number[] = [HAP_SECURITY.STAY_ARM, HAP_SECURITY.AWAY_ARM]
  if (p.supportsNightArming) {
    values.push(HAP_SECURITY.NIGHT_ARM)
  }
  values.push(HAP_SECURITY.DISARMED)
  return values
}

export function targetToArmMode(target: number): ArmMode | 'disarm' | undefined {
  switch (target) {
    case HAP_SECURITY.STAY_ARM: return 'stay'
    case HAP_SECURITY.AWAY_ARM: return 'away'
    case HAP_SECURITY.NIGHT_ARM: return 'night'
    case HAP_SECURITY.DISARMED: return 'disarm'
    default: return undefined
  }
}

const TYPE_TO_KIND: Partial<Record<number, SensorServiceKind>> = {
  [SensorDeviceType.Contact]: 'contact',
  [SensorDeviceType.ContactShock]: 'contact',
  [SensorDeviceType.GlassBreak]: 'contact',
  [SensorDeviceType.PanelGlassBreak]: 'contact',
  [SensorDeviceType.Motion]: 'motion',
  [SensorDeviceType.PanelMotion]: 'motion',
  [SensorDeviceType.Smoke]: 'smoke',
  [SensorDeviceType.CarbonMonoxide]: 'co',
}

function kindFromState(state: SensorState): SensorServiceKind | undefined {
  switch (state) {
    case SensorState.Closed:
    case SensorState.Open:
      return 'contact'
    case SensorState.Idle:
    case SensorState.Active:
      return 'motion'
    case SensorState.Dry:
    case SensorState.Wet:
      return 'leak'
    default:
      return undefined
  }
}

export function sensorServiceKind(s: Pick<Sensor, 'kind' | 'deviceType' | 'state'>): SensorServiceKind | undefined {
  if (s.kind === 'water') {
    return 'leak'
  }
  if (s.deviceType !== null && SKIPPED_DEVICE_TYPES.has(s.deviceType)) {
    return undefined
  }
  if (s.deviceType !== null && TYPE_TO_KIND[s.deviceType]) {
    return TYPE_TO_KIND[s.deviceType]
  }
  return kindFromState(s.state)
}

/** States that do not say whether a contact is open now. OpenedClosed describes a transition, not a final state. */
const INCONCLUSIVE_CONTACT_STATES: ReadonlySet<SensorState> = new Set([SensorState.Unknown, SensorState.OpenedClosed, SensorState.Issue])

export function isInconclusiveContactState(state: SensorState): boolean {
  return INCONCLUSIVE_CONTACT_STATES.has(state)
}

export function contactSensorState(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function motionDetected(state: SensorState): boolean {
  return state === SensorState.Active
}

export function smokeDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function carbonMonoxideDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function leakDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Wet ? 1 : 0
}
