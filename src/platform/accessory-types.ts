import type { HAP, Service, WithUUID } from 'homebridge'

import type { Logger } from '../api/types.js'

/** The subset of Homebridge's PlatformAccessory the handlers use, so tests can supply a hap-nodejs Accessory. */
export interface AccessoryLike {
  displayName: string
  UUID: string
  context: Record<string, unknown>
  getService: (service: WithUUID<typeof Service>) => Service | undefined
  addService: (service: WithUUID<typeof Service>, name?: string) => Service
  removeService: (service: Service) => void
}

export interface AccessoryContext {
  hap: HAP
  log: Logger
}

export interface StoredAccessoryContext {
  id: string
  kind: string
  name: string
}
