import { describe, expect, it } from 'vitest'

import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION, USER_AGENT } from '../src/settings.js'

describe('settings', () => {
  it('exposes stable plugin identifiers', () => {
    expect(PLATFORM_NAME).toBe('AlarmDotCom')
    expect(PLUGIN_NAME).toBe('@omarshahine/homebridge-alarm-dot-com')
    expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+/)
    expect(USER_AGENT).toBe(`homebridge-alarm-dot-com/${PLUGIN_VERSION}`)
  })
})
