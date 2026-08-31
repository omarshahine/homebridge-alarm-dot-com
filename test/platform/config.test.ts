import { describe, expect, it } from 'vitest'

import { parseConfig } from '../../src/platform/config.js'

describe('parseConfig', () => {
  it('applies defaults, including silent arming for every mode', () => {
    const cfg = parseConfig({ platform: 'AlarmDotCom', username: 'u', password: 'p' })
    expect(cfg).toEqual({
      name: 'Alarm.com',
      username: 'u',
      password: 'p',
      twoFactorToken: undefined,
      armingModes: {
        stay: { noEntryDelay: false, silentArming: true, forceBypass: false },
        away: { noEntryDelay: false, silentArming: true, forceBypass: false },
        night: { noEntryDelay: false, silentArming: true, forceBypass: false },
      },
      ignoredDevices: [],
      pollIntervalSeconds: 60,
      reconcileIntervalMinutes: 30,
      logLevel: 'info',
    })
  })

  it('honours overrides and clamps intervals to their floors', () => {
    const cfg = parseConfig({
      name: 'House',
      username: 'u',
      password: 'p',
      twoFactorToken: 'T',
      armingModes: { away: { silentArming: false, forceBypass: true } },
      ignoredDevices: ['1-2', ' 1-3 '],
      pollIntervalSeconds: 5,
      reconcileIntervalMinutes: 1,
      logLevel: 'debug',
    })
    expect(cfg.name).toBe('House')
    expect(cfg.twoFactorToken).toBe('T')
    expect(cfg.armingModes.away).toEqual({ noEntryDelay: false, silentArming: false, forceBypass: true })
    expect(cfg.armingModes.stay.silentArming).toBe(true)
    expect(cfg.ignoredDevices).toEqual(['1-2', '1-3'])
    expect(cfg.pollIntervalSeconds).toBe(30)
    expect(cfg.reconcileIntervalMinutes).toBe(5)
    expect(cfg.logLevel).toBe('debug')
  })

  it('throws a readable error when credentials are missing', () => {
    expect(() => parseConfig({ platform: 'AlarmDotCom' })).toThrow(/username.*password|password.*username/)
    expect(() => parseConfig({ username: 'u' })).toThrow(/password/)
  })
})
