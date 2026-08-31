import type { FetchLike } from '../api/http.js'
import type { Logger } from '../api/types.js'

import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'

import { AuthStore } from '../api/auth-store.js'
import { AlarmDotComClient } from '../api/client.js'
import { AlarmDotComError, OtpRequiredError } from '../api/errors.js'
import { TWO_FACTOR_COOKIE } from '../api/http.js'
import { OtpMethod } from '../api/types.js'
import { USER_AGENT } from '../settings.js'

export interface UiDeps {
  storagePath: string
  fetch?: FetchLike
  logger?: Logger
  hostname?: string
  deviceName?: string
  now?: () => number
}

export interface StatusResponse {
  signedIn: boolean
  username?: string
  deviceName?: string
  enrolledAt?: string
  updatedAt?: string
  tokenFile: string
}

export interface OtpMethodInfo {
  method: OtpMethod
  label: string
  needsCode: boolean
}

export interface DeviceSummary {
  systemName: string
  partitions: number
  sensors: number
}

export type LoginResponse
  = | { status: 'ok', summary: DeviceSummary }
    | { status: 'otp', sessionId: string, methods: OtpMethodInfo[] }

export const SESSION_TTL_MS = 600_000

interface PendingSession {
  client: AlarmDotComClient
  username: string
  createdAt: number
}

export class UiHandlers {
  private readonly store: AuthStore
  private readonly sessions = new Map<string, PendingSession>()
  private readonly now: () => number

  constructor(private readonly deps: UiDeps) {
    this.store = new AuthStore(deps.storagePath)
    this.now = deps.now ?? (() => Date.now())
  }

  get deviceName(): string {
    return this.deps.deviceName ?? `Homebridge (${this.deps.hostname ?? osHostname()})`
  }

  async status(payload: { username?: string }): Promise<StatusResponse> {
    const username = payload?.username?.trim()
    const stored = username ? await this.store.load(username) : undefined
    return {
      signedIn: Boolean(stored),
      username,
      deviceName: stored?.deviceName,
      enrolledAt: stored?.enrolledAt,
      updatedAt: stored?.updatedAt,
      tokenFile: this.store.filePath,
    }
  }

  async login(payload: { username: string, password: string }): Promise<LoginResponse> {
    const username = payload.username.trim()
    const stored = await this.store.load(username)
    const client = new AlarmDotComClient({
      username,
      password: payload.password,
      twoFactorToken: stored?.token,
      fetch: this.deps.fetch,
      logger: this.deps.logger,
      userAgent: USER_AGENT,
    })
    try {
      await client.login()
    } catch (error) {
      if (error instanceof OtpRequiredError) {
        this.pruneSessions()
        const sessionId = randomUUID()
        this.sessions.set(sessionId, { client, username, createdAt: this.now() })
        return { status: 'otp', sessionId, methods: describeMethods(error) }
      }
      throw error
    }
    // Alarm.com may rotate the trusted-device token on a normal login; keep auth.json current.
    const rotated = client.http.getCookie(TWO_FACTOR_COOKIE)
    if (rotated && rotated !== stored?.token) {
      await this.store.save(username, { token: rotated })
    }
    return { status: 'ok', summary: await summarize(client) }
  }

  async requestCode(payload: { sessionId: string, method: OtpMethod }): Promise<{ sent: boolean }> {
    const session = this.session(payload.sessionId)
    await session.client.requestOtp(payload.method)
    return { sent: payload.method !== OtpMethod.App }
  }

  async verify(payload: { sessionId: string, method: OtpMethod, code: string }): Promise<{ status: 'ok', summary: DeviceSummary }> {
    const session = this.session(payload.sessionId)
    await session.client.verifyOtp(payload.code.trim(), payload.method)
    const token = await session.client.trustDevice(this.deviceName)
    await this.store.save(session.username, { token, deviceName: this.deviceName })
    this.sessions.delete(payload.sessionId)
    return { status: 'ok', summary: await summarize(session.client) }
  }

  async forget(payload: { username: string }): Promise<{ removed: boolean }> {
    const existing = await this.store.load(payload.username.trim())
    await this.store.remove(payload.username.trim())
    return { removed: Boolean(existing) }
  }

  private session(id: string): PendingSession {
    this.pruneSessions()
    const session = this.sessions.get(id)
    if (!session) {
      throw new AlarmDotComError('That sign-in session has expired or is unknown. Start again.')
    }
    return session
  }

  private pruneSessions(): void {
    const cutoff = this.now() - SESSION_TTL_MS
    for (const [id, session] of this.sessions) {
      if (session.createdAt < cutoff) {
        this.sessions.delete(id)
      }
    }
  }
}

function describeMethods(error: OtpRequiredError): OtpMethodInfo[] {
  return error.methods.map((method) => {
    switch (method) {
      case OtpMethod.App:
        return { method, label: 'Authenticator app', needsCode: false }
      case OtpMethod.Sms:
        return { method, label: `Text message to ${error.maskedPhone ?? 'your phone'}`, needsCode: true }
      case OtpMethod.Email:
        return { method, label: `Email to ${error.maskedEmail ?? 'your address'}`, needsCode: true }
      default:
        throw new Error(`Unknown OtpMethod: ${method}`)
    }
  })
}

async function summarize(client: AlarmDotComClient): Promise<DeviceSummary> {
  const snapshot = await client.getSnapshot()
  return { systemName: snapshot.system.name, partitions: snapshot.partitions.length, sensors: snapshot.sensors.length }
}
