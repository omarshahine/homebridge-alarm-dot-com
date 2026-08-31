import type { AccessoryLike } from '../../src/platform/accessory-types.js'

import * as hap from '@homebridge/hap-nodejs'

export { hap }

export function makeAccessory(name: string, id: string): AccessoryLike & { raw: hap.Accessory } {
  const raw = new hap.Accessory(name, hap.uuid.generate(`alarm-dot-com:${id}`))
  return {
    raw,
    displayName: name,
    UUID: raw.UUID,
    context: {},
    getService: s => raw.getService(s),
    addService: (s, n) => raw.addService(s, n ?? name),
    removeService: s => raw.removeService(s),
  }
}

export function value(service: hap.Service, characteristic: hap.WithUUID<new () => hap.Characteristic>): unknown {
  return service.getCharacteristic(characteristic).value
}
