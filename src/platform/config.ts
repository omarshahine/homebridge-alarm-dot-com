import type { ArmMode } from '../api/types.js'

export interface ArmingModeConfig {
  noEntryDelay: boolean
  silentArming: boolean
  forceBypass: boolean
}

export interface PluginConfig {
  name: string
  username: string
  password: string
  twoFactorToken?: string
  armingModes: Record<ArmMode, ArmingModeConfig>
  ignoredDevices: string[]
  pollIntervalSeconds: number
  reconcileIntervalMinutes: number
  logLevel: 'info' | 'debug'
}

export const DEFAULT_ARMING_MODE: ArmingModeConfig = { noEntryDelay: false, silentArming: true, forceBypass: false }
export const DEFAULT_ARMING_MODES: Record<ArmMode, ArmingModeConfig> = {
  stay: { ...DEFAULT_ARMING_MODE },
  away: { ...DEFAULT_ARMING_MODE },
  night: { ...DEFAULT_ARMING_MODE },
}
export const MIN_POLL_SECONDS = 30
export const MIN_RECONCILE_MINUTES = 5

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function clampedInt(value: unknown, fallback: number, min: number): number {
  const n = typeof value === 'number' ? Math.round(value) : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) ? Math.max(n, min) : fallback
}

function armingMode(raw: unknown): ArmingModeConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    noEntryDelay: typeof r.noEntryDelay === 'boolean' ? r.noEntryDelay : DEFAULT_ARMING_MODE.noEntryDelay,
    silentArming: typeof r.silentArming === 'boolean' ? r.silentArming : DEFAULT_ARMING_MODE.silentArming,
    forceBypass: typeof r.forceBypass === 'boolean' ? r.forceBypass : DEFAULT_ARMING_MODE.forceBypass,
  }
}

export function parseConfig(raw: Record<string, unknown>): PluginConfig {
  const username = nonEmptyString(raw.username)
  const password = nonEmptyString(raw.password)
  const missing = [!username && 'username', !password && 'password'].filter(Boolean)
  if (missing.length > 0) {
    throw new Error(`Alarm.com config is missing ${missing.join(' and ')}. Open the plugin settings and sign in.`)
  }
  const modes = (raw.armingModes && typeof raw.armingModes === 'object' ? raw.armingModes : {}) as Record<string, unknown>
  const ignored = Array.isArray(raw.ignoredDevices) ? raw.ignoredDevices : []
  return {
    name: nonEmptyString(raw.name) ?? 'Alarm.com',
    username: username!,
    password: password!,
    twoFactorToken: nonEmptyString(raw.twoFactorToken),
    armingModes: {
      stay: armingMode(modes.stay),
      away: armingMode(modes.away),
      night: armingMode(modes.night),
    },
    ignoredDevices: ignored.map(v => String(v).trim()).filter(v => v !== ''),
    pollIntervalSeconds: clampedInt(raw.pollIntervalSeconds, 60, MIN_POLL_SECONDS),
    reconcileIntervalMinutes: clampedInt(raw.reconcileIntervalMinutes, 30, MIN_RECONCILE_MINUTES),
    logLevel: raw.logLevel === 'debug' ? 'debug' : 'info',
  }
}
