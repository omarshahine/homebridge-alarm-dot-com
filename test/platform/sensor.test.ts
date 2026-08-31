import type { Sensor } from '../../src/api/types.js'

import { describe, expect, it } from 'vitest'

import { SensorState, silentLogger } from '../../src/api/types.js'
import { SensorAccessory } from '../../src/platform/sensor.js'
import { hap, makeAccessory, value } from '../helpers/hap.js'

function sensor(overrides: Partial<Sensor> = {}): Sensor {
  return { id: '1-2', kind: 'sensor', name: 'Front Door', deviceType: 1, state: SensorState.Closed, isBypassed: false, isMalfunctioning: false, lowBattery: false, batteryLevel: null, ...overrides }
}

function build(s: Sensor, kind: Parameters<typeof SensorAccessory>[3] = 'contact') {
  const accessory = makeAccessory(s.name, s.id)
  const handler = new SensorAccessory({ hap, log: silentLogger }, accessory, s, kind)
  return { accessory, handler }
}

describe('sensorAccessory', () => {
  it('creates a ContactSensor with status characteristics', () => {
    const { accessory, handler } = build(sensor({ state: SensorState.Open, lowBattery: true, isMalfunctioning: true, isBypassed: true }))
    const service = accessory.getService(hap.Service.ContactSensor)!
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
    expect(value(service, hap.Characteristic.StatusLowBattery)).toBe(1)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    expect(value(service, hap.Characteristic.StatusActive)).toBe(false)
    expect(accessory.getService(hap.Service.Battery)).toBeUndefined()
    expect(accessory.context).toMatchObject({ id: '1-2', kind: 'contact' })
    handler.update(sensor({ state: SensorState.Closed }))
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(0)
    expect(value(service, hap.Characteristic.StatusActive)).toBe(true)
  })

  it('adds a Battery service when a level is reported', () => {
    const { accessory } = build(sensor({ batteryLevel: 42, lowBattery: false }))
    const battery = accessory.getService(hap.Service.Battery)!
    expect(value(battery, hap.Characteristic.BatteryLevel)).toBe(42)
    expect(value(battery, hap.Characteristic.StatusLowBattery)).toBe(0)
  })

  it('maps motion, smoke, co and leak kinds', () => {
    const motion = build(sensor({ deviceType: 2, state: SensorState.Active }), 'motion')
    expect(value(motion.accessory.getService(hap.Service.MotionSensor)!, hap.Characteristic.MotionDetected)).toBe(true)
    const smoke = build(sensor({ deviceType: 5, state: SensorState.Open }), 'smoke')
    expect(value(smoke.accessory.getService(hap.Service.SmokeSensor)!, hap.Characteristic.SmokeDetected)).toBe(1)
    const co = build(sensor({ deviceType: 6, state: SensorState.Closed }), 'co')
    expect(value(co.accessory.getService(hap.Service.CarbonMonoxideSensor)!, hap.Characteristic.CarbonMonoxideDetected)).toBe(0)
    const leak = build(sensor({ kind: 'water', deviceType: null, state: SensorState.Wet }), 'leak')
    expect(value(leak.accessory.getService(hap.Service.LeakSensor)!, hap.Characteristic.LeakDetected)).toBe(1)
  })

  it('removes a stale service of another kind', () => {
    const accessory = makeAccessory('Front Door', '1-2')
    accessory.addService(hap.Service.MotionSensor, 'Front Door')
    new SensorAccessory({ hap, log: silentLogger }, accessory, sensor(), 'contact')
    expect(accessory.getService(hap.Service.MotionSensor)).toBeUndefined()
    expect(accessory.getService(hap.Service.ContactSensor)).toBeDefined()
  })

  it('applies websocket events for state, bypass, and tamper', () => {
    const { accessory, handler } = build(sensor())
    const service = accessory.getService(hap.Service.ContactSensor)!
    handler.applyEvent({ deviceId: '1-2', eventType: 15, sensorState: SensorState.Open })
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
    handler.applyEvent({ deviceId: '1-2', eventType: 13, bypassed: true })
    expect(value(service, hap.Characteristic.StatusActive)).toBe(false)
    handler.applyEvent({ deviceId: '1-2', eventType: 7, tampered: true })
    expect(value(service, hap.Characteristic.StatusTampered)).toBe(1)
    handler.applyEvent({ deviceId: '1-2', eventType: 0, sensorState: SensorState.Closed })
    expect(value(service, hap.Characteristic.StatusTampered)).toBe(0)
    expect(handler.sensor.state).toBe(SensorState.Closed)
  })
})
