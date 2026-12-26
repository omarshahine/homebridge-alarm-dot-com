import type { Service, WithUUID } from 'homebridge'

import type { DeviceEvent, Sensor, SensorKind } from '../api/types.js'
import type { AccessoryContext, AccessoryLike } from './accessory-types.js'
import type { SensorServiceKind } from './mapping.js'

import { SensorState } from '../api/types.js'
import { PLUGIN_VERSION } from '../settings.js'
import { carbonMonoxideDetected, contactSensorState, isInconclusiveContactState, leakDetected, motionDetected, smokeDetected } from './mapping.js'

const MODEL: Record<SensorServiceKind, string> = {
  contact: 'Contact Sensor',
  motion: 'Motion Sensor',
  smoke: 'Smoke Detector',
  co: 'Carbon Monoxide Detector',
  leak: 'Water Sensor',
}

export class SensorAccessory {
  readonly id: string
  readonly sensorKind: SensorKind
  private readonly service: Service
  private current: Sensor
  private eventRevision = 0
  private stateRevision = 0
  private bypassRevision = 0
  private tamperRevision = 0

  constructor(private readonly deps: AccessoryContext, private readonly accessory: AccessoryLike, sensor: Sensor, readonly kind: SensorServiceKind) {
    this.id = sensor.id
    this.sensorKind = sensor.kind
    this.current = sensor
    const { Service, Characteristic } = deps.hap

    accessory.context.id = sensor.id
    accessory.context.kind = kind
    accessory.context.name = sensor.name
    accessory.context.sensorKind = sensor.kind

    const info = accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation)
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Alarm.com')
      .setCharacteristic(Characteristic.Model, MODEL[kind])
      .setCharacteristic(Characteristic.SerialNumber, sensor.id)
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION)

    const wanted = this.serviceType(kind)
    for (const other of ['contact', 'motion', 'smoke', 'co', 'leak'] as SensorServiceKind[]) {
      const type = this.serviceType(other)
      const existing = accessory.getService(type)
      if (existing && type !== wanted) {
        accessory.removeService(existing)
      }
    }
    this.service = accessory.getService(wanted) ?? accessory.addService(wanted, sensor.name)
    this.service.setCharacteristic(Characteristic.Name, sensor.name)
    this.update(sensor)
  }

  get sensor(): Sensor {
    return this.current
  }

  get liveRevision(): number {
    return this.eventRevision
  }

  update(sensor: Sensor, readRevision = this.liveRevision, keepTamper = false): void {
    // Merge REST fields with any live fields updated since the read began. An open
    // contact also stays open until a read says that it closed.
    const keepState = this.stateRevision > readRevision
      || (this.kind === 'contact' && this.current.state === SensorState.Open && isInconclusiveContactState(sensor.state))
    sensor = {
      ...sensor,
      state: keepState ? this.current.state : sensor.state,
      isBypassed: this.bypassRevision > readRevision ? this.current.isBypassed : sensor.isBypassed,
    }
    const { Service, Characteristic } = this.deps.hap
    this.current = sensor
    this.applyState(sensor.state)
    this.service.updateCharacteristic(Characteristic.StatusLowBattery, sensor.lowBattery ? 1 : 0)
    this.service.updateCharacteristic(Characteristic.StatusActive, !sensor.isBypassed)
    if (!keepTamper && this.tamperRevision <= readRevision) {
      this.service.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.NOT_TAMPERED)
    }
    this.setFault(sensor.isMalfunctioning)
    if (sensor.batteryLevel !== null) {
      const battery = this.accessory.getService(Service.Battery) ?? this.accessory.addService(Service.Battery, `${sensor.name} Battery`)
      battery.updateCharacteristic(Characteristic.BatteryLevel, Math.max(0, Math.min(100, sensor.batteryLevel)))
      battery.updateCharacteristic(Characteristic.StatusLowBattery, sensor.lowBattery ? 1 : 0)
      battery.updateCharacteristic(Characteristic.ChargingState, Characteristic.ChargingState.NOT_CHARGEABLE)
    }
  }

  applyEvent(event: DeviceEvent): void {
    const { Characteristic } = this.deps.hap
    if (event.sensorState !== undefined) {
      this.stateRevision = ++this.eventRevision
      this.update({ ...this.current, state: event.sensorState })
    }
    if (event.bypassed !== undefined) {
      this.bypassRevision = ++this.eventRevision
      this.update({ ...this.current, isBypassed: event.bypassed })
    }
    if (event.tampered) {
      this.tamperRevision = ++this.eventRevision
      this.service.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.TAMPERED)
      this.deps.log.warn(`"${this.current.name}" reported tamper`)
    }
  }

  setFault(on: boolean): void {
    const { Characteristic } = this.deps.hap
    this.service.updateCharacteristic(Characteristic.StatusFault, on ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT)
  }

  private applyState(state: Sensor['state']): void {
    const { Characteristic } = this.deps.hap
    switch (this.kind) {
      case 'contact':
        this.service.updateCharacteristic(Characteristic.ContactSensorState, contactSensorState(state))
        break
      case 'motion':
        this.service.updateCharacteristic(Characteristic.MotionDetected, motionDetected(state))
        break
      case 'smoke':
        this.service.updateCharacteristic(Characteristic.SmokeDetected, smokeDetected(state))
        break
      case 'co':
        this.service.updateCharacteristic(Characteristic.CarbonMonoxideDetected, carbonMonoxideDetected(state))
        break
      case 'leak':
        this.service.updateCharacteristic(Characteristic.LeakDetected, leakDetected(state))
        break
    }
  }

  private serviceType(kind: SensorServiceKind): WithUUID<typeof Service> {
    const { Service } = this.deps.hap
    switch (kind) {
      case 'contact': return Service.ContactSensor
      case 'motion': return Service.MotionSensor
      case 'smoke': return Service.SmokeSensor
      case 'co': return Service.CarbonMonoxideSensor
      case 'leak': return Service.LeakSensor
    }
  }
}
