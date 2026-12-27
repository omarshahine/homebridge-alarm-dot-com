export enum PartitionState {
  Unknown = 0,
  Disarmed = 1,
  ArmedStay = 2,
  ArmedAway = 3,
  ArmedNight = 4,
  Hidden = 5,
}

export enum SensorState {
  Unknown = 0,
  Closed = 1,
  Open = 2,
  Idle = 3,
  Active = 4,
  Dry = 5,
  Wet = 6,
  Full = 7,
  Low = 8,
  OpenedClosed = 9,
  Issue = 10,
  Ok = 11,
}

export enum SensorDeviceType {
  Contact = 1,
  Motion = 2,
  Smoke = 5,
  CarbonMonoxide = 6,
  HeatOrFreeze = 8,
  PanicButton = 9,
  FixedPanic = 10,
  Siren = 14,
  GlassBreak = 19,
  ContactShock = 52,
  PanelImageSensor = 68,
  MobilePhone = 69,
  PanelGlassBreak = 83,
  PanelMotion = 89,
}

export enum ArmingOption {
  BypassSensors = 0,
  NoEntryDelay = 1,
  SilentArming = 2,
  NightArming = 3,
  SelectivelyBypass = 4,
  ForceArm = 5,
}

export enum OtpMethod {
  App = 1,
  Sms = 2,
  Email = 4,
}

export type ArmMode = 'stay' | 'away' | 'night'

export interface ArmOptions {
  noEntryDelay?: boolean
  silentArming?: boolean
  forceBypass?: boolean
}

export interface JsonApiRef {
  id: string
  type: string
}

export interface JsonApiRelationship {
  data?: JsonApiRef | JsonApiRef[] | null
  meta?: { count?: string | number }
}

export interface JsonApiResource<A = Record<string, unknown>> {
  id: string
  type: string
  attributes: A
  relationships?: Record<string, JsonApiRelationship>
}

export interface JsonApiError {
  status?: string
  code?: number
  detail?: string
  title?: string
}

export interface JsonApiDocument<D = JsonApiResource | JsonApiResource[]> {
  data: D
  included?: JsonApiResource[]
  meta?: Record<string, unknown>
  errors?: JsonApiError[]
}

export interface Identity {
  identityId: string
  systemId: string
  keepAliveUrl: string
  inactivityWarningTimeoutMs: number
  logoutTimeoutMs: number
}

export interface TwoFactorStatus {
  isCurrentDeviceTrusted: boolean
  enabledMethods: OtpMethod[]
  showSuggestedSetup: boolean
  maskedEmail?: string
  maskedPhone?: string
}

export interface LoginResult {
  identity: Identity
  twoFactor: TwoFactorStatus
}

export interface SystemInfo {
  id: string
  name: string
  partitionIds: string[]
  sensorIds: string[]
  waterSensorIds: string[]
}

export interface Partition {
  id: string
  name: string
  state: PartitionState
  desiredState: PartitionState
  hasActiveAlarm: boolean
  needsClearIssuesPrompt: boolean
  isMalfunctioning: boolean
  hideForceBypass: boolean
  armingOptions: Record<ArmMode, ArmingOption[]>
  supportsNightArming: boolean
  /** Start order of the REST read that returned this partition. A higher number started later. */
  readOrder?: number
}

export type SensorKind = 'sensor' | 'water'

export interface Sensor {
  id: string
  kind: SensorKind
  name: string
  deviceType: number | null
  state: SensorState
  isBypassed: boolean
  isMalfunctioning: boolean
  lowBattery: boolean
  batteryLevel: number | null
}

export interface DeviceSnapshot {
  system: SystemInfo
  partitions: Partition[]
  sensors: Sensor[]
}

export interface DeviceEvent {
  deviceId: string
  eventType: number
  partitionState?: PartitionState
  alarm?: 'triggered' | 'pending' | 'cancelled'
  sensorState?: SensorState
  bypassed?: boolean
  tampered?: true
}

export interface Logger {
  debug: (message: string, ...args: unknown[]) => void
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
