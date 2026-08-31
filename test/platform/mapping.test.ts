import { describe, expect, it } from 'vitest'

import { PartitionState, SensorDeviceType, SensorState } from '../../src/api/types.js'
import {
  carbonMonoxideDetected,
  contactSensorState,
  HAP_SECURITY,
  leakDetected,
  motionDetected,
  partitionCurrentState,
  partitionTargetState,
  sensorServiceKind,
  smokeDetected,
  targetToArmMode,
  validTargetStates,
} from '../../src/platform/mapping.js'

describe('partition mapping', () => {
  it.each([
    [PartitionState.Disarmed, false, HAP_SECURITY.DISARMED],
    [PartitionState.ArmedStay, false, HAP_SECURITY.STAY_ARM],
    [PartitionState.ArmedAway, false, HAP_SECURITY.AWAY_ARM],
    [PartitionState.ArmedNight, false, HAP_SECURITY.NIGHT_ARM],
    [PartitionState.ArmedAway, true, HAP_SECURITY.ALARM_TRIGGERED],
    [PartitionState.Disarmed, true, HAP_SECURITY.ALARM_TRIGGERED],
    [PartitionState.Unknown, false, undefined],
    [PartitionState.Hidden, false, undefined],
  ])('current state %s alarm=%s -> %s', (state, hasActiveAlarm, expected) => {
    expect(partitionCurrentState({ state, hasActiveAlarm })).toBe(expected)
  })

  it('maps target state without an alarm value', () => {
    expect(partitionTargetState(PartitionState.ArmedNight)).toBe(HAP_SECURITY.NIGHT_ARM)
    expect(partitionTargetState(PartitionState.Unknown)).toBeUndefined()
  })

  it('offers night only when supported', () => {
    expect(validTargetStates({ supportsNightArming: true })).toEqual([0, 1, 2, 3])
    expect(validTargetStates({ supportsNightArming: false })).toEqual([0, 1, 3])
  })

  it('maps HomeKit targets to arm modes', () => {
    expect(targetToArmMode(HAP_SECURITY.STAY_ARM)).toBe('stay')
    expect(targetToArmMode(HAP_SECURITY.AWAY_ARM)).toBe('away')
    expect(targetToArmMode(HAP_SECURITY.NIGHT_ARM)).toBe('night')
    expect(targetToArmMode(HAP_SECURITY.DISARMED)).toBe('disarm')
    expect(targetToArmMode(HAP_SECURITY.ALARM_TRIGGERED)).toBeUndefined()
  })
})

describe('sensorServiceKind', () => {
  it.each([
    [SensorDeviceType.Contact, SensorState.Closed, 'contact'],
    [SensorDeviceType.ContactShock, SensorState.Closed, 'contact'],
    [SensorDeviceType.Motion, SensorState.Idle, 'motion'],
    [SensorDeviceType.PanelMotion, SensorState.Idle, 'motion'],
    [SensorDeviceType.Smoke, SensorState.Closed, 'smoke'],
    [SensorDeviceType.CarbonMonoxide, SensorState.Closed, 'co'],
    [SensorDeviceType.GlassBreak, SensorState.Closed, 'contact'],
    [SensorDeviceType.PanelGlassBreak, SensorState.Closed, 'contact'],
    [SensorDeviceType.PanicButton, SensorState.Unknown, undefined],
    [SensorDeviceType.FixedPanic, SensorState.Unknown, undefined],
    [SensorDeviceType.Siren, SensorState.Unknown, undefined],
    [SensorDeviceType.PanelImageSensor, SensorState.Unknown, undefined],
    [SensorDeviceType.MobilePhone, SensorState.Unknown, undefined],
    [SensorDeviceType.HeatOrFreeze, SensorState.Closed, 'contact'],
    [SensorDeviceType.HeatOrFreeze, SensorState.Idle, 'motion'],
    [777, SensorState.Open, 'contact'],
    [777, SensorState.Active, 'motion'],
    [777, SensorState.Wet, 'leak'],
    [777, SensorState.Unknown, undefined],
    [null, SensorState.Closed, 'contact'],
  ])('deviceType %s state %s -> %s', (deviceType, state, expected) => {
    expect(sensorServiceKind({ kind: 'sensor', deviceType, state })).toBe(expected)
  })

  it('always maps water sensors to leak', () => {
    expect(sensorServiceKind({ kind: 'water', deviceType: null, state: SensorState.Unknown })).toBe('leak')
  })
})

describe('sensor characteristic values', () => {
  it('maps states to HAP values', () => {
    expect(contactSensorState(SensorState.Open)).toBe(1)
    expect(contactSensorState(SensorState.Closed)).toBe(0)
    expect(contactSensorState(SensorState.Unknown)).toBe(0)
    expect(motionDetected(SensorState.Active)).toBe(true)
    expect(motionDetected(SensorState.Idle)).toBe(false)
    expect(smokeDetected(SensorState.Open)).toBe(1)
    expect(smokeDetected(SensorState.Closed)).toBe(0)
    expect(carbonMonoxideDetected(SensorState.Open)).toBe(1)
    expect(leakDetected(SensorState.Wet)).toBe(1)
    expect(leakDetected(SensorState.Dry)).toBe(0)
  })
})
