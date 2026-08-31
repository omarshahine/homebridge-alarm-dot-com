import type { API, Logging, PlatformAccessory } from 'homebridge'

import { EventEmitter } from 'node:events'

import { vi } from 'vitest'

import { hap } from './hap.js'

class FakePlatformAccessory {
  readonly UUID: string
  readonly displayName: string
  context: Record<string, unknown> = {}
  private readonly raw: InstanceType<typeof hap.Accessory>

  constructor(displayName: string, uuid: string) {
    this.displayName = displayName
    this.UUID = uuid
    this.raw = new hap.Accessory(displayName, uuid)
  }

  getService(s: any) {
    return this.raw.getService(s)
  }

  addService(s: any, name?: string) {
    return this.raw.addService(s, name ?? this.displayName)
  }

  removeService(s: any) {
    this.raw.removeService(s)
  }
}

export function fakeHomebridge(storagePath: string) {
  const emitter = new EventEmitter()
  const registered: PlatformAccessory[] = []
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories: vi.fn((_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list)),
    unregisterPlatformAccessories: vi.fn((_p: string, _n: string, list: PlatformAccessory[]) => {
      for (const a of list) {
        const i = registered.indexOf(a)
        if (i >= 0) {
          registered.splice(i, 1)
        }
      }
    }),
    updatePlatformAccessories: vi.fn(),
    on: (event: string, cb: () => void) => emitter.on(event, cb),
    user: { storagePath: () => storagePath },
  } as unknown as API
  const log = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() }) as unknown as Logging
  return { api, log, emitter, registered }
}
