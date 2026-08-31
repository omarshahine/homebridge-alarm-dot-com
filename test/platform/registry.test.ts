import type { DeviceSnapshot, Partition, Sensor } from '../../src/api/types.js'

import { describe, expect, it } from 'vitest'

import { PartitionState, SensorState } from '../../src/api/types.js'
import { planAccessories } from '../../src/platform/registry.js'

const partition: Partition = { id: '1-1', name: 'Home', state: PartitionState.Disarmed, desiredState: PartitionState.Disarmed, hasActiveAlarm: false, needsClearIssuesPrompt: false, isMalfunctioning: false, hideForceBypass: false, armingOptions: { stay: [], away: [], night: [] }, supportsNightArming: false }
const contact: Sensor = { id: '1-2', kind: 'sensor', name: 'Door', deviceType: 1, state: SensorState.Closed, isBypassed: false, isMalfunctioning: false, lowBattery: false, batteryLevel: null }
const motion: Sensor = { ...contact, id: '1-3', name: 'Motion', deviceType: 2, state: SensorState.Idle }
const fob: Sensor = { ...contact, id: '1-4', name: 'Fob', deviceType: 9, state: SensorState.Unknown }
const snapshot: DeviceSnapshot = { system: { id: 's', name: 'Home', partitionIds: ['1-1'], sensorIds: ['1-2', '1-3', '1-4'], waterSensorIds: [] }, partitions: [partition], sensors: [contact, motion, fob] }

describe('planAccessories', () => {
  it('adds everything on a cold start and skips unsupported devices with a reason', () => {
    const plan = planAccessories(snapshot, new Map(), [])
    expect(plan.add.map(d => [d.id, d.kind])).toEqual([['1-1', 'partition'], ['1-2', 'contact'], ['1-3', 'motion']])
    expect(plan.keep).toEqual([])
    expect(plan.remove).toEqual([])
    expect(plan.skipped).toEqual([{ id: '1-4', name: 'Fob', reason: 'unsupported device type 9' }])
  })

  it('keeps cached accessories, removes vanished ones, and recreates on kind change', () => {
    const existing = new Map([
      ['1-1', { kind: 'partition' }],
      ['1-2', { kind: 'motion' }],
      ['1-9', { kind: 'contact' }],
    ])
    const plan = planAccessories(snapshot, existing, [])
    expect(plan.keep.map(d => d.id)).toEqual(['1-1'])
    expect(plan.recreate.map(d => [d.id, d.kind])).toEqual([['1-2', 'contact']])
    expect(plan.add.map(d => d.id)).toEqual(['1-3'])
    expect(plan.remove).toEqual(['1-9'])
  })

  it('treats ignored devices as removed and never adds them', () => {
    const plan = planAccessories(snapshot, new Map([['1-3', { kind: 'motion' }]]), ['1-3', '1-2'])
    expect(plan.add.map(d => d.id)).toEqual(['1-1'])
    expect(plan.remove).toEqual(['1-3'])
    expect(plan.skipped).toEqual([
      { id: '1-2', name: 'Door', reason: 'ignored by config' },
      { id: '1-3', name: 'Motion', reason: 'ignored by config' },
      { id: '1-4', name: 'Fob', reason: 'unsupported device type 9' },
    ])
  })
})
