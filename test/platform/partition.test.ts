import type { Partition } from '../../src/api/types.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArmingOption, PartitionState, silentLogger } from '../../src/api/types.js'
import { DEFAULT_ARMING_MODES } from '../../src/platform/config.js'
import { HAP_SECURITY } from '../../src/platform/mapping.js'
import { PartitionAccessory } from '../../src/platform/partition.js'
import { hap, makeAccessory, value } from '../helpers/hap.js'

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
    armingOptions: { stay: [ArmingOption.SilentArming], away: [ArmingOption.SilentArming], night: [ArmingOption.SilentArming, ArmingOption.NightArming] },
    supportsNightArming: true,
    ...overrides,
  }
}

function build(overrides: Partial<Partition> = {}) {
  const client = {
    arm: vi.fn(async () => {}),
    disarm: vi.fn(async () => {}),
    getPartition: vi.fn(async (_id: string, onReadStart?: () => void) => {
      onReadStart?.()
      return partition(overrides)
    }),
  }
  const accessory = makeAccessory('Home', '1-1')
  const handler = new PartitionAccessory({ hap, log: silentLogger, client, armingModes: DEFAULT_ARMING_MODES }, accessory, partition(overrides))
  const service = accessory.getService(hap.Service.SecuritySystem)!
  return { client, accessory, handler, service }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('partitionAccessory', () => {
  it('creates a SecuritySystem service with info and initial state', () => {
    const { accessory, service } = build({ state: PartitionState.ArmedStay })
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).props.validValues).toEqual([0, 1, 2, 3])
    const info = accessory.getService(hap.Service.AccessoryInformation)!
    expect(value(info, hap.Characteristic.Manufacturer)).toBe('Alarm.com')
    expect(value(info, hap.Characteristic.SerialNumber)).toBe('1-1')
    expect(accessory.context).toMatchObject({ id: '1-1', kind: 'partition' })
  })

  it('omits NIGHT_ARM when the panel does not support it', () => {
    const { service } = build({ supportsNightArming: false })
    expect(service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).props.validValues).toEqual([0, 1, 3])
  })

  it('reflects alarms and faults on update', () => {
    const { handler, service } = build()
    handler.update(partition({ state: PartitionState.ArmedAway, hasActiveAlarm: true, needsClearIssuesPrompt: true }))
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.AWAY_ARM)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    handler.update(partition({ state: PartitionState.Unknown }))
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
  })

  it('arms with the configured options and keeps the optimistic target until the panel confirms', async () => {
    const { client, handler, service } = build()
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenCalledWith(expect.objectContaining({ id: '1-1' }), 'away', DEFAULT_ARMING_MODES.away)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.AWAY_ARM)
    handler.update(partition({ state: PartitionState.Disarmed }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.AWAY_ARM)
    handler.update(partition({ state: PartitionState.ArmedAway }))
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.AWAY_ARM)
    handler.update(partition({ state: PartitionState.Disarmed }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('reverts a stale optimistic target after the TTL', async () => {
    const { handler, service } = build()
    await handler.setTargetState(HAP_SECURITY.STAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    vi.advanceTimersByTime(61_000)
    handler.update(partition({ state: PartitionState.Disarmed }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('disarms and maps night to the night mode', async () => {
    const { client, handler } = build()
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.disarm).toHaveBeenCalledWith('1-1')
    await handler.setTargetState(HAP_SECURITY.NIGHT_ARM)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenLastCalledWith(expect.anything(), 'night', DEFAULT_ARMING_MODES.night)
  })

  it.each([HAP_SECURITY.AWAY_ARM, HAP_SECURITY.DISARMED])('reverts failed HAP target %s and marks a fault', async (target) => {
    const { client, service } = build({ state: PartitionState.ArmedStay })
    client.arm.mockRejectedValueOnce(new Error('boom'))
    client.disarm.mockRejectedValueOnce(new Error('boom'))
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(target)
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
  })

  it('restores the last known target if panel state becomes unknown before failure', async () => {
    const { client, handler, service } = build()
    const command = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(command.promise)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    handler.update(partition({ state: PartitionState.Unknown }))
    command.reject(new Error('timeout'))
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
  })

  it.each([HAP_SECURITY.AWAY_ARM, HAP_SECURITY.DISARMED])('acknowledges HAP target %s before the cloud command finishes', async (target) => {
    const { client, service } = build({ state: PartitionState.ArmedStay })
    const command = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(command.promise)
    client.disarm.mockReturnValueOnce(command.promise)
    let acknowledged = false
    const write = service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(target).then(() => {
      acknowledged = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(acknowledged).toBe(true)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(target)
    command.resolve()
    await write
  })

  it('keeps commands ordered and prevents an older failure from reverting a newer target', async () => {
    const { client, handler, service } = build()
    const arm = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(arm.promise)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.disarm).not.toHaveBeenCalled()
    arm.reject(new Error('timed out'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.disarm).toHaveBeenCalledTimes(1)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(0)
  })

  it('rolls back rapid Away then Stay failures to confirmed Disarmed', async () => {
    const { client, service } = build()
    const away = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(away.promise).mockRejectedValueOnce(new Error('stay rejected'))
    const target = service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState)
    await target.handleSetRequest(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await target.handleSetRequest(HAP_SECURITY.STAY_ARM)
    away.reject(new Error('away rejected'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenCalledTimes(2)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('keeps the original cached baseline across rapid failed writes from Unknown', async () => {
    const { client, handler, service } = build({ state: PartitionState.Unknown })
    const target = service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState)
    service.updateCharacteristic(hap.Characteristic.SecuritySystemTargetState, HAP_SECURITY.DISARMED)
    const away = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(away.promise).mockRejectedValueOnce(new Error('stay rejected'))
    await target.handleSetRequest(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await target.handleSetRequest(HAP_SECURITY.STAY_ARM)
    away.reject(new Error('away rejected'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenCalledTimes(2)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    handler.update(partition({ state: PartitionState.Unknown }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('does not confirm a queued disarm from a poll before its POST starts', async () => {
    const { client, handler, service } = build()
    const away = Promise.withResolvers<void>()
    const disarm = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(away.promise)
    client.disarm.mockReturnValueOnce(disarm.promise)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    handler.update(partition({ state: PartitionState.Disarmed }))
    handler.applyEvent({ deviceId: '1-1', eventType: 10, partitionState: PartitionState.ArmedAway })
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    away.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.disarm).toHaveBeenCalledTimes(1)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    handler.applyEvent({ deviceId: '1-1', eventType: 8, partitionState: PartitionState.Disarmed })
    disarm.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('rolls back to newer panel confirmation received while a POST is outstanding', async () => {
    const { client, handler, service } = build()
    const command = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(command.promise)
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    handler.applyEvent({ deviceId: '1-1', eventType: 9, partitionState: PartitionState.ArmedStay })
    command.reject(new Error('rejected'))
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
  })

  it('does not spend the pending target TTL waiting in the command queue', async () => {
    const { client, handler, service } = build()
    const away = Promise.withResolvers<void>()
    const stay = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(away.promise).mockReturnValueOnce(stay.promise)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await handler.setTargetState(HAP_SECURITY.STAY_ARM)
    await vi.advanceTimersByTimeAsync(61_000)
    handler.update(partition())
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    away.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(59_000)
    handler.update(partition())
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    await vi.advanceTimersByTimeAsync(2_000)
    handler.update(partition())
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    stay.resolve()
  })

  it.each([HAP_SECURITY.AWAY_ARM, HAP_SECURITY.DISARMED])('preserves a platform fault during successful target %s acknowledgment', async (target) => {
    const { client, handler, service } = build({ state: PartitionState.ArmedStay, hasActiveAlarm: true })
    const command = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(command.promise)
    client.disarm.mockReturnValueOnce(command.promise)
    await handler.setTargetState(target)
    await vi.advanceTimersByTimeAsync(0)
    handler.setFault(true)
    command.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    if (target === HAP_SECURITY.DISARMED) {
      expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.STAY_ARM)
    }
  })

  it('does not fault a later successful disarm for a superseded Away timeout', async () => {
    const { client, handler, service } = build()
    const away = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(away.promise)
    client.getPartition.mockRejectedValueOnce(new Error('refresh offline'))
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    away.reject(new DOMException('timeout', 'TimeoutError'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getPartition).toHaveBeenCalledTimes(1)
    expect(client.disarm).toHaveBeenCalledTimes(1)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(0)
  })

  it('rejects invalid targets before accepting a command', async () => {
    const { client, handler } = build()
    await expect(handler.setTargetState(99)).rejects.toBeInstanceOf(hap.HapStatusError)
    expect(client.arm).not.toHaveBeenCalled()
  })

  it('does not reinstate an old target after confirming and superseding websocket events', async () => {
    const { client, handler, service } = build()
    const command = Promise.withResolvers<void>()
    client.arm.mockReturnValueOnce(command.promise)
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    handler.applyEvent({ deviceId: '1-1', eventType: 10, partitionState: PartitionState.ArmedAway })
    handler.applyEvent({ deviceId: '1-1', eventType: 8, partitionState: PartitionState.Disarmed })
    command.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('preserves a new alarm event after disarm confirmation but before the response', async () => {
    const { client, handler, service } = build({ state: PartitionState.ArmedAway })
    const command = Promise.withResolvers<void>()
    client.disarm.mockReturnValueOnce(command.promise)
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    await vi.advanceTimersByTimeAsync(0)
    handler.applyEvent({ deviceId: '1-1', eventType: 8, partitionState: PartitionState.Disarmed })
    handler.applyEvent({ deviceId: '1-1', eventType: 1, alarm: 'triggered' })
    command.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
  })

  it.each([
    [HAP_SECURITY.DISARMED, HAP_SECURITY.AWAY_ARM],
    [HAP_SECURITY.AWAY_ARM, HAP_SECURITY.DISARMED],
  ])('restores cached target %s after a definite failure from Unknown', async (previous, target) => {
    const { client, handler, service } = build({ state: PartitionState.Unknown })
    service.updateCharacteristic(hap.Characteristic.SecuritySystemTargetState, previous)
    client.arm.mockRejectedValueOnce(new Error('rejected'))
    client.disarm.mockRejectedValueOnce(new Error('rejected'))
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(target)
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(previous)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    handler.update(partition({ state: PartitionState.Unknown }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(previous)
  })

  it('leaves a timeout unconfirmed and sets both states from the immediate refresh', async () => {
    const { client, service } = build()
    const refresh = Promise.withResolvers<Partition>()
    client.getPartition.mockImplementationOnce(async (_id, onReadStart) => {
      onReadStart?.()
      return refresh.promise
    })
    client.arm.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.arm).toHaveBeenCalledTimes(1)
    expect(client.getPartition).toHaveBeenCalledWith('1-1', expect.any(Function))
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.AWAY_ARM)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.DISARMED)
    refresh.resolve(partition({ state: PartitionState.ArmedStay }))
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.STAY_ARM)
  })

  it('preserves an alarm event received during a timeout refresh', async () => {
    const { client, handler, service } = build()
    const refresh = Promise.withResolvers<Partition>()
    client.getPartition.mockImplementationOnce(async (_id, onReadStart) => {
      onReadStart?.()
      return refresh.promise
    })
    client.disarm.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getPartition).toHaveBeenCalledOnce()

    handler.applyEvent({ deviceId: '1-1', eventType: 1, alarm: 'triggered' })
    refresh.resolve(partition())
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
  })

  it('accepts websocket state after a timeout refresh fails', async () => {
    const { client, handler, service } = build()
    client.arm.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    client.getPartition.mockRejectedValueOnce(new Error('offline'))
    await handler.setTargetState(HAP_SECURITY.AWAY_ARM)
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    handler.applyEvent({ deviceId: '1-1', eventType: 9, partitionState: PartitionState.ArmedStay })
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.STAY_ARM)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(0)
  })

  it('never clears an active alarm on a disarm timeout', async () => {
    const { client, service } = build({ state: PartitionState.Disarmed, hasActiveAlarm: true })
    const refresh = Promise.withResolvers<Partition>()
    client.getPartition.mockImplementationOnce(async (_id, onReadStart) => {
      onReadStart?.()
      return refresh.promise
    })
    client.disarm.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    await service.getCharacteristic(hap.Characteristic.SecuritySystemTargetState).handleSetRequest(HAP_SECURITY.DISARMED)
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    refresh.resolve(partition({ state: PartitionState.Disarmed, hasActiveAlarm: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
    expect(client.disarm).toHaveBeenCalledTimes(1)
  })

  it('applies websocket events', () => {
    const { handler, service } = build()
    handler.applyEvent({ deviceId: '1-1', eventType: 10, partitionState: PartitionState.ArmedAway })
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.AWAY_ARM)
    handler.applyEvent({ deviceId: '1-1', eventType: 1, alarm: 'triggered' })
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.ALARM_TRIGGERED)
    handler.applyEvent({ deviceId: '1-1', eventType: 238, alarm: 'cancelled' })
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.AWAY_ARM)
    handler.applyEvent({ deviceId: '1-1', eventType: 8, partitionState: PartitionState.Disarmed })
    expect(value(service, hap.Characteristic.SecuritySystemCurrentState)).toBe(HAP_SECURITY.DISARMED)
  })
})
