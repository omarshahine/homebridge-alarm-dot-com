import { describe, expect, it } from 'vitest'

import { UnexpectedResponseError } from '../../src/api/errors.js'
import { maskEmail, maskPhone, parseIdentity, parsePartition, parseSensor, parseSystem, parseTwoFactorStatus, resourcesOf } from '../../src/api/parsers.js'
import { ArmingOption, OtpMethod, PartitionState, SensorState } from '../../src/api/types.js'
import { fixture } from '../helpers/fixtures.js'

describe('parseIdentity', () => {
  it('reads identity id, system id, and session timeouts', () => {
    expect(parseIdentity(fixture('identities.json'))).toEqual({
      identityId: '15672471',
      systemId: '13276704',
      keepAliveUrl: '/web/KeepAlive.aspx',
      inactivityWarningTimeoutMs: 780000,
      logoutTimeoutMs: 900000,
    })
  })

  it('falls back to defaults when session properties are missing', () => {
    const doc = { data: [{ id: '1', type: 'identity/identity', attributes: {}, relationships: { selectedSystem: { data: { id: '9', type: 'systems/system' } } } }] }
    expect(parseIdentity(doc)).toMatchObject({ identityId: '1', systemId: '9', keepAliveUrl: '/web/KeepAlive.aspx', inactivityWarningTimeoutMs: 780000 })
  })

  it('throws when no identity or system is present', () => {
    expect(() => parseIdentity({ data: [] })).toThrow(UnexpectedResponseError)
  })
})

describe('parseTwoFactorStatus', () => {
  it('decodes the enabled-methods bitmask and masks contact details', () => {
    expect(parseTwoFactorStatus(fixture('twofactor-untrusted.json'))).toEqual({
      isCurrentDeviceTrusted: false,
      enabledMethods: [OtpMethod.App, OtpMethod.Sms],
      showSuggestedSetup: false,
      maskedEmail: 'u***@example.com',
      maskedPhone: '***-***-1234',
    })
  })

  it('reports trusted devices and setup nags', () => {
    expect(parseTwoFactorStatus(fixture('twofactor-trusted.json'))).toMatchObject({ isCurrentDeviceTrusted: true, enabledMethods: [OtpMethod.App] })
    expect(parseTwoFactorStatus(fixture('twofactor-setup-required.json'))).toMatchObject({ showSuggestedSetup: true, enabledMethods: [] })
  })
})

describe('parseSystem', () => {
  it('collects device ids by type', () => {
    expect(parseSystem(fixture('system.json'))).toEqual({
      id: '13276704',
      name: 'Home',
      partitionIds: ['103238342-1'],
      sensorIds: ['103238342-2', '103238342-3', '103238342-4', '103238342-5'],
      waterSensorIds: ['103238342-9'],
    })
  })
})

describe('parsePartition', () => {
  it('maps attributes and arming options per mode', () => {
    const [resource] = resourcesOf(fixture('partitions.json'))
    const p = parsePartition(resource)
    expect(p).toMatchObject({
      id: '103238342-1',
      name: 'Home',
      state: PartitionState.Disarmed,
      desiredState: PartitionState.Disarmed,
      hasActiveAlarm: false,
      needsClearIssuesPrompt: false,
      hideForceBypass: false,
      supportsNightArming: true,
    })
    expect(p.armingOptions.stay).toEqual([ArmingOption.BypassSensors, ArmingOption.NoEntryDelay, ArmingOption.SilentArming, ArmingOption.SelectivelyBypass])
    expect(p.armingOptions.night).toContain(ArmingOption.NightArming)
  })

  it('reports no night arming when option 3 is absent', () => {
    const [resource] = resourcesOf(fixture('partitions.json'))
    const attrs = resource.attributes as Record<string, unknown>
    attrs.extendedArmingOptions = { ArmedStay: [2], ArmedAway: [2], ArmedNight: [2] }
    expect(parsePartition(resource).supportsNightArming).toBe(false)
  })
})

describe('parseSensor', () => {
  it('maps sensor and water sensor attributes', () => {
    const sensors = resourcesOf(fixture('sensors.json')).map(r => parseSensor(r, 'sensor'))
    expect(sensors[0]).toEqual({ id: '103238342-2', kind: 'sensor', name: 'Front Door', deviceType: 1, state: SensorState.Closed, isBypassed: false, isMalfunctioning: false, lowBattery: false, batteryLevel: 100 })
    expect(sensors[1]).toMatchObject({ lowBattery: true, batteryLevel: null, state: SensorState.Idle })
    const [water] = resourcesOf(fixture('water-sensors.json')).map(r => parseSensor(r, 'water'))
    expect(water).toMatchObject({ kind: 'water', deviceType: null, state: SensorState.Dry, lowBattery: true, batteryLevel: 5 })
  })
})

describe('masking', () => {
  it('masks email and phone', () => {
    expect(maskEmail('omar@example.com')).toBe('o***@example.com')
    expect(maskEmail('nonsense')).toBe('***')
    expect(maskPhone('2065551234')).toBe('***-***-1234')
    expect(maskPhone('12')).toBe('***')
  })
})
