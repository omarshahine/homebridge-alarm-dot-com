import type { DeviceSnapshot, Partition, Sensor } from '../api/types.js'
import type { SensorServiceKind } from './mapping.js'

import { sensorServiceKind } from './mapping.js'

export type DeviceKind = 'partition' | SensorServiceKind

export interface PlannedDevice {
  id: string
  name: string
  kind: DeviceKind
  device: Partition | Sensor
}

export interface RegistryPlan {
  add: PlannedDevice[]
  keep: PlannedDevice[]
  recreate: PlannedDevice[]
  remove: string[]
  skipped: Array<{ id: string, name: string, reason: string }>
}

export function planAccessories(snapshot: DeviceSnapshot, existing: Map<string, { kind: string }>, ignoredDevices: string[]): RegistryPlan {
  const ignored = new Set(ignoredDevices)
  const plan: RegistryPlan = { add: [], keep: [], recreate: [], remove: [], skipped: [] }
  const wanted: PlannedDevice[] = []

  for (const partition of snapshot.partitions) {
    if (ignored.has(partition.id)) {
      plan.skipped.push({ id: partition.id, name: partition.name, reason: 'ignored by config' })
      continue
    }
    wanted.push({ id: partition.id, name: partition.name, kind: 'partition', device: partition })
  }
  for (const sensor of snapshot.sensors) {
    if (ignored.has(sensor.id)) {
      plan.skipped.push({ id: sensor.id, name: sensor.name, reason: 'ignored by config' })
      continue
    }
    const kind = sensorServiceKind(sensor)
    if (!kind) {
      plan.skipped.push({ id: sensor.id, name: sensor.name, reason: `unsupported device type ${sensor.deviceType ?? 'unknown'}` })
      continue
    }
    wanted.push({ id: sensor.id, name: sensor.name, kind, device: sensor })
  }

  const wantedIds = new Set(wanted.map(d => d.id))
  for (const device of wanted) {
    const cached = existing.get(device.id)
    if (!cached) {
      plan.add.push(device)
    } else if (cached.kind === device.kind) {
      plan.keep.push(device)
    } else {
      plan.recreate.push(device)
    }
  }
  for (const id of existing.keys()) {
    if (!wantedIds.has(id)) {
      plan.remove.push(id)
    }
  }
  return plan
}
