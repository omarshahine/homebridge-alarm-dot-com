import type { Partition } from '../../src/api/types.js'

import { describe, expect, it } from 'vitest'

import { buildArmBody, DISARM_BODY } from '../../src/api/arming.js'
import { AlarmDotComError } from '../../src/api/errors.js'
import { ArmingOption, PartitionState } from '../../src/api/types.js'

function partition(overrides: Partial<Partition> = {}): Partition {
  return {
    id: '1-1',
    name: 'Home',
    state: PartitionState.Disarmed,
    desiredState: PartitionState.Disarmed,
    hasActiveAlarm: false,
    needsClearIssuesPrompt: false,
    isMalfunctioning: false,
    hideForceBypass: false,
    armingOptions: {
      stay: [ArmingOption.BypassSensors, ArmingOption.NoEntryDelay, ArmingOption.SilentArming],
      away: [ArmingOption.NoEntryDelay],
      night: [ArmingOption.SilentArming, ArmingOption.NightArming],
    },
    supportsNightArming: true,
    ...overrides,
  }
}

describe('buildArmBody', () => {
  it('passes supported options through', () => {
    const { body, dropped } = buildArmBody(partition(), 'stay', { noEntryDelay: true, silentArming: true, forceBypass: true })
    expect(body).toEqual({ statePollOnly: false, forceBypass: true, noEntryDelay: true, silentArming: true, nightArming: false, selectiveBypass: false, forceArm: false })
    expect(dropped).toEqual([])
  })

  it('drops options the panel does not list for that mode and reports them', () => {
    const { body, dropped } = buildArmBody(partition(), 'away', { noEntryDelay: true, silentArming: true, forceBypass: true })
    expect(body).toMatchObject({ noEntryDelay: true, silentArming: false, forceBypass: false })
    expect(dropped).toEqual(['silentArming', 'forceBypass'])
  })

  it('always allows forceBypass when hideForceBypass is set', () => {
    const { body } = buildArmBody(partition({ hideForceBypass: true }), 'away', { forceBypass: true })
    expect(body.forceBypass).toBe(true)
  })

  it('sets nightArming for night mode and refuses when unsupported', () => {
    expect(buildArmBody(partition(), 'night', {}).body.nightArming).toBe(true)
    expect(() => buildArmBody(partition({ supportsNightArming: false, armingOptions: { stay: [], away: [], night: [] } }), 'night', {})).toThrow(AlarmDotComError)
  })

  it('exports an all-false disarm body', () => {
    expect(DISARM_BODY).toEqual({ statePollOnly: false, forceBypass: false, noEntryDelay: false, silentArming: false, nightArming: false, selectiveBypass: false, forceArm: false })
  })
})
