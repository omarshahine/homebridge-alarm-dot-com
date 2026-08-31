import type { ArmMode, ArmOptions, Partition } from './types.js'

import { AlarmDotComError } from './errors.js'
import { ArmingOption } from './types.js'

export interface ArmBody {
  statePollOnly: false
  forceBypass: boolean
  noEntryDelay: boolean
  silentArming: boolean
  nightArming: boolean
  selectiveBypass: false
  forceArm: false
}

export const DISARM_BODY: ArmBody = Object.freeze({
  statePollOnly: false,
  forceBypass: false,
  noEntryDelay: false,
  silentArming: false,
  nightArming: false,
  selectiveBypass: false,
  forceArm: false,
}) as ArmBody

/**
 * Build the JSON body for armStay/armAway, keeping only options the panel
 * advertises for the requested mode. Returns the names of any dropped options.
 */
export function buildArmBody(partition: Partition, mode: ArmMode, options: ArmOptions): { body: ArmBody, dropped: string[] } {
  const allowed = new Set(partition.armingOptions[mode] ?? [])
  const droppedSet = new Set<string>()

  const permit = (name: keyof ArmOptions, option: ArmingOption, always = false): boolean => {
    if (!options[name]) {
      return false
    }
    if (always || allowed.has(option)) {
      return true
    }
    droppedSet.add(name)
    return false
  }

  if (mode === 'night' && !partition.supportsNightArming) {
    throw new AlarmDotComError(`Partition "${partition.name}" does not support night arming`)
  }

  const body: ArmBody = {
    statePollOnly: false,
    forceBypass: permit('forceBypass', ArmingOption.BypassSensors, partition.hideForceBypass),
    noEntryDelay: permit('noEntryDelay', ArmingOption.NoEntryDelay),
    silentArming: permit('silentArming', ArmingOption.SilentArming),
    nightArming: mode === 'night',
    selectiveBypass: false,
    forceArm: false,
  }

  // Return dropped options in the order they appear in ArmOptions
  const dropped: string[] = []
  if (droppedSet.has('noEntryDelay')) {
    dropped.push('noEntryDelay')
  }

  if (droppedSet.has('silentArming')) {
    dropped.push('silentArming')
  }

  if (droppedSet.has('forceBypass')) {
    dropped.push('forceBypass')
  }

  return { body, dropped }
}
