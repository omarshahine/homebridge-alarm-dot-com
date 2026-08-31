import type { ArmMode, Identity, JsonApiDocument, JsonApiRef, JsonApiResource, Partition, Sensor, SensorKind, SystemInfo, TwoFactorStatus } from './types.js'

import { UnexpectedResponseError } from './errors.js'
import { ArmingOption, OtpMethod, PartitionState, SensorState } from './types.js'

type Attrs = Record<string, unknown>

function attrs(resource: JsonApiResource | undefined): Attrs {
  return (resource?.attributes ?? {}) as Attrs
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function bool(value: unknown): boolean {
  return value === true
}

function refIds(rel: { data?: JsonApiRef | JsonApiRef[] | null } | undefined): string[] {
  const data = rel?.data
  if (!data) {
    return []
  }
  return (Array.isArray(data) ? data : [data]).map(ref => String(ref.id))
}

export function resourcesOf(doc: unknown): JsonApiResource[] {
  const data = (doc as JsonApiDocument | undefined)?.data
  if (!data) {
    return []
  }
  return Array.isArray(data) ? data : [data]
}

export function maskEmail(email: string): string {
  const at = email.indexOf('@')
  if (at < 1) {
    return '***'
  }
  return `${email[0]}***${email.slice(at)}`
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  if (digits.length < 4) {
    return '***'
  }
  return `***-***-${digits.slice(-4)}`
}

export function parseIdentity(doc: unknown): Identity {
  const [identity] = resourcesOf(doc)
  const systemId = refIds(identity?.relationships?.selectedSystem)[0]
  if (!identity?.id || !systemId) {
    throw new UnexpectedResponseError('Alarm.com identities response did not include an identity with a selected system')
  }
  const session = (attrs(identity).applicationSessionProperties ?? {}) as Attrs
  return {
    identityId: String(identity.id),
    systemId,
    keepAliveUrl: str(session.keepAliveUrl, '/web/KeepAlive.aspx'),
    inactivityWarningTimeoutMs: num(session.inactivityWarningTimeoutMs, 780_000),
    logoutTimeoutMs: num(session.logoutTimeoutMs, 900_000),
  }
}

export function parseTwoFactorStatus(doc: unknown): TwoFactorStatus {
  const [resource] = resourcesOf(doc)
  const a = attrs(resource)
  const mask = num(a.enabledTwoFactorTypes, 0)
  const enabledMethods = [OtpMethod.App, OtpMethod.Sms, OtpMethod.Email].filter(m => (mask & m) === m)
  const phone = (a.smsMobileNumber as Attrs | undefined)?.mobileNumber
  return {
    isCurrentDeviceTrusted: bool(a.isCurrentDeviceTrusted),
    enabledMethods,
    showSuggestedSetup: bool(a.showSuggestedSetup),
    maskedEmail: typeof a.email === 'string' && a.email ? maskEmail(a.email) : undefined,
    maskedPhone: typeof phone === 'string' && phone ? maskPhone(phone) : undefined,
  }
}

export function parseSystem(doc: unknown): SystemInfo {
  const [system] = resourcesOf(doc)
  if (!system?.id) {
    throw new UnexpectedResponseError('Alarm.com system response was empty')
  }
  const rel = system.relationships ?? {}
  return {
    id: String(system.id),
    name: str(attrs(system).description, 'Alarm.com'),
    partitionIds: refIds(rel.partitions),
    sensorIds: refIds(rel.sensors),
    waterSensorIds: refIds(rel.waterSensors),
  }
}

const MODE_KEYS: Record<ArmMode, string> = { stay: 'ArmedStay', away: 'ArmedAway', night: 'ArmedNight' }

function partitionState(value: unknown): PartitionState {
  const n = num(value, PartitionState.Unknown)
  return n >= PartitionState.Unknown && n <= PartitionState.Hidden ? n as PartitionState : PartitionState.Unknown
}

export function parsePartition(resource: JsonApiResource): Partition {
  const a = attrs(resource)
  const extended = (a.extendedArmingOptions ?? {}) as Record<string, unknown>
  const armingOptions = {} as Record<ArmMode, ArmingOption[]>
  for (const mode of Object.keys(MODE_KEYS) as ArmMode[]) {
    const list = extended[MODE_KEYS[mode]]
    armingOptions[mode] = Array.isArray(list) ? list.filter((v): v is ArmingOption => typeof v === 'number') : []
  }
  return {
    id: String(resource.id),
    name: str(a.description, 'Security System'),
    state: partitionState(a.state),
    desiredState: partitionState(a.desiredState),
    hasActiveAlarm: bool(a.hasActiveAlarm),
    needsClearIssuesPrompt: bool(a.needsClearIssuesPrompt),
    isMalfunctioning: bool(a.isMalfunctioning),
    hideForceBypass: bool(a.hideForceBypass),
    armingOptions,
    supportsNightArming: armingOptions.night.includes(ArmingOption.NightArming),
  }
}

function sensorState(value: unknown): SensorState {
  const n = num(value, SensorState.Unknown)
  return n >= SensorState.Unknown && n <= SensorState.Ok ? n as SensorState : SensorState.Unknown
}

export function parseSensor(resource: JsonApiResource, kind: SensorKind): Sensor {
  const a = attrs(resource)
  return {
    id: String(resource.id),
    kind,
    name: str(a.description, 'Sensor'),
    deviceType: typeof a.deviceType === 'number' ? a.deviceType : null,
    state: sensorState(a.state),
    isBypassed: bool(a.isBypassed),
    isMalfunctioning: bool(a.isMalfunctioning),
    lowBattery: bool(a.lowBattery) || bool(a.criticalBattery),
    batteryLevel: typeof a.batteryLevelNull === 'number' ? a.batteryLevelNull : null,
  }
}
