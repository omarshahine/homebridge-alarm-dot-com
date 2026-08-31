# homebridge-alarm-dot-com Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A clean-room Homebridge plugin for Alarm.com exposing partitions and sensors to HomeKit, with one-time MFA enrollment (Config UI wizard + CLI), a single long-lived session, and WebSocket state updates.

**Architecture:** `src/api/` is a pure TypeScript Alarm.com client (cookie jar, login, MFA, session upkeep, discovery, commands, WebSocket) with no Homebridge imports. `src/platform/` maps client state onto HAP services. The Config UI server (`homebridge-ui/server.js` -> `src/ui/handlers.ts`) and the CLI (`src/cli.ts`) both drive the same client and the same `AuthStore`.

**Tech Stack:** TypeScript 6 (ESM, `module: ES2022`, `moduleResolution: bundler`, so every relative import uses a `.js` extension), Node 22+ native `fetch` and `WebSocket`, `tough-cookie` 6, `@homebridge/plugin-ui-utils` 2, Vitest 4, `@antfu/eslint-config` (no semicolons, single quotes, trailing commas, 2-space indent).

**Spec:** `docs/superpowers/specs/2026-08-31-homebridge-alarm-dot-com-design.md`

## Global Constraints

- Clean room: never copy code from `node-alarm-dot-com`, `homebridge-node-alarm-dot-com`, `homebridge-alarmdotcom-next`, or `pyalarmdotcomajax`. The spec is the protocol reference.
- `src/api/**` must not import from `homebridge`, `@homebridge/*`, or `src/platform/**`.
- Runtime dependencies are exactly `tough-cookie` and `@homebridge/plugin-ui-utils`. No `axios`, `node-fetch`, `ws`.
- Engines: Node `^22 || ^24`, Homebridge `^1.8.0 || ^2.0.0` (already in `package.json`).
- All relative imports end in `.js` (e.g. `import { x } from './errors.js'`), including in tests.
- Platform name `AlarmDotCom`, plugin name `homebridge-alarm-dot-com`, HAP UUID namespace `alarm-dot-com:<deviceId>`.
- Base URL `https://www.alarm.com`. User-Agent `homebridge-alarm-dot-com/<version>`.
- Never log cookie values, `AjaxRequestUniqueKey`, passwords, or OTP codes, even at debug.
- Timers created by the client must be `.unref()`'d so tests and the CLI can exit.
- Never re-login on a timer. Re-login only after a 401/403.
- `silentArming` defaults to `true` for stay, away, and night.
- Commit after every task with a conventional-commit message. Never commit `WORKLOG.md` (public repo).
- Lint with `npm run lint` before each commit; the ESLint config is strict (`--max-warnings=0`).

## File Structure

| File | Responsibility |
|---|---|
| `src/settings.ts` | `PLATFORM_NAME`, `PLUGIN_NAME`, `PLUGIN_VERSION`, `USER_AGENT` |
| `src/index.ts` | `registerPlatform` only |
| `src/api/errors.ts` | Typed error classes and `errorFromResponse()` |
| `src/api/types.ts` | Enums (`PartitionState`, `SensorState`, `SensorDeviceType`, `ArmingOption`, `OtpMethod`), domain models (`Partition`, `Sensor`, `SystemInfo`, `Identity`, `TwoFactorStatus`), JSON:API shapes |
| `src/api/http.ts` | `HttpSession`: cookie jar, header assembly, manual redirect following, error mapping, redacted debug logging |
| `src/api/login-page.ts` | `parseLoginForm(html)` for ASP.NET hidden fields |
| `src/api/parsers.ts` | Pure JSON:API -> domain model parsers |
| `src/api/arming.ts` | `buildArmBody()` validation of arming options |
| `src/api/client.ts` | `AlarmDotComClient`: login, MFA, session upkeep, discovery, commands, websocket token |
| `src/api/websocket.ts` | `parseFrame()` and `EventStream` |
| `src/api/auth-store.ts` | `AuthStore` for `auth.json` |
| `src/api/index.ts` | Barrel export for UI server and CLI |
| `src/platform/config.ts` | `parseConfig()` -> `PluginConfig` with defaults |
| `src/platform/mapping.ts` | Pure Alarm.com -> HAP value functions |
| `src/platform/partition.ts` | `PartitionAccessory` |
| `src/platform/sensor.ts` | `SensorAccessory` |
| `src/platform/registry.ts` | Pure diff of snapshot vs cached accessories |
| `src/platform/platform.ts` | `AlarmDotComPlatform` wiring |
| `src/ui/handlers.ts` | Wizard request handlers (testable, no ui-utils import) |
| `homebridge-ui/server.js` | Thin `HomebridgePluginUiServer` shim |
| `homebridge-ui/public/index.html` | Wizard UI |
| `src/cli.ts` | `login` / `logout` commands |
| `config.schema.json` | Config UI schema |
| `test/helpers/fake-fetch.ts` | Route-table fake `fetch` |
| `test/helpers/routes.ts` | Standard Alarm.com route sets built from fixtures |
| `test/fixtures/*` | Recorded-shape responses |

---

### Task 1: Project setup and settings module

**Files:**
- Modify: `package.json`
- Create: `src/settings.ts`
- Create: `test/settings.test.ts`
- Create: `vitest.config.ts`

**Interfaces:**
- Produces: `PLATFORM_NAME = 'AlarmDotCom'`, `PLUGIN_NAME = 'homebridge-alarm-dot-com'`, `PLUGIN_VERSION: string`, `USER_AGENT: string`.

- [ ] **Step 1: Install dependencies**

```bash
npm install tough-cookie@^6.0.2 @homebridge/plugin-ui-utils@^2.2.6
npm install --save-dev @homebridge/hap-nodejs@^2.2.2
```

- [ ] **Step 2: Update package.json scripts, bin, and files**

Edit `package.json` so these keys read:

```json
"bin": {
  "homebridge-alarm-dot-com": "dist/cli.js"
},
"files": [
  "dist",
  "homebridge-ui",
  "config.schema.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE"
],
"scripts": {
  "lint": "eslint src test --max-warnings=0",
  "lint:fix": "eslint src test --fix",
  "build": "rimraf ./dist && tsc",
  "watch": "npm run build && npm link && nodemon",
  "prepare": "npm run build",
  "prepublishOnly": "npm run lint && npm run build && npm test",
  "test": "vitest run",
  "test:watch": "vitest watch"
}
```

- [ ] **Step 3: Create vitest.config.ts**

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
})
```

- [ ] **Step 4: Write the failing test**

`test/settings.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION, USER_AGENT } from '../src/settings.js'

describe('settings', () => {
  it('exposes stable plugin identifiers', () => {
    expect(PLATFORM_NAME).toBe('AlarmDotCom')
    expect(PLUGIN_NAME).toBe('homebridge-alarm-dot-com')
    expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+/)
    expect(USER_AGENT).toBe(`homebridge-alarm-dot-com/${PLUGIN_VERSION}`)
  })
})
```

- [ ] **Step 5: Run test to verify it fails**

Run: `npx vitest run test/settings.test.ts`
Expected: FAIL, cannot resolve `../src/settings.js`.

- [ ] **Step 6: Write src/settings.ts**

```ts
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string }

export const PLATFORM_NAME = 'AlarmDotCom'
export const PLUGIN_NAME = 'homebridge-alarm-dot-com'
export const PLUGIN_VERSION: string = pkg.version
export const USER_AGENT = `${PLUGIN_NAME}/${PLUGIN_VERSION}`
```

- [ ] **Step 7: Run test, lint, build**

Run: `npx vitest run test/settings.test.ts && npm run lint && npm run build`
Expected: test PASS, lint clean, `dist/settings.js` exists.

- [ ] **Step 8: Commit**

```bash
git add package.json package-lock.json vitest.config.ts src/settings.ts test/settings.test.ts
git commit -m "chore: add runtime deps, vitest config, and settings module"
```

---

### Task 2: Error classes and domain types

**Files:**
- Create: `src/api/errors.ts`
- Create: `src/api/types.ts`
- Create: `test/api/errors.test.ts`

**Interfaces:**
- Produces (errors): `AlarmDotComError`, `InvalidCredentialsError`, `AccountLockedError`, `MfaSetupRequiredError`, `OtpRequiredError`, `InvalidOtpError`, `SessionExpiredError`, `NotAuthorizedError`, `RateLimitedError`, `ValidationError`, `UnexpectedResponseError`, `errorFromResponse(status: number, url: string, body: unknown): AlarmDotComError`.
- Produces (types): enums and interfaces listed below, used verbatim by every later task.

- [ ] **Step 1: Write the failing test**

`test/api/errors.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import {
  AlarmDotComError,
  errorFromResponse,
  NotAuthorizedError,
  OtpRequiredError,
  RateLimitedError,
  SessionExpiredError,
  ValidationError,
} from '../../src/api/errors.js'

describe('errorFromResponse', () => {
  it('maps HTTP 401 and 403 to SessionExpiredError', () => {
    expect(errorFromResponse(401, 'https://x/a', null)).toBeInstanceOf(SessionExpiredError)
    expect(errorFromResponse(403, 'https://x/a', { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] })).toBeInstanceOf(SessionExpiredError)
  })

  it('maps JSON:API error codes even when the HTTP status is 200', () => {
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 409 }] })).toBeInstanceOf(OtpRequiredError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 423 }] })).toBeInstanceOf(NotAuthorizedError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 406 }] })).toBeInstanceOf(NotAuthorizedError)
    expect(errorFromResponse(200, 'https://x/a', { errors: [{ code: 422, detail: 'The entered verification code is invalid.' }] })).toBeInstanceOf(ValidationError)
    expect(errorFromResponse(429, 'https://x/a', null)).toBeInstanceOf(RateLimitedError)
  })

  it('includes status, url and detail in the message and never says [object Object]', () => {
    const err = errorFromResponse(500, 'https://www.alarm.com/web/api/x', { errors: [{ detail: 'boom' }] })
    expect(err).toBeInstanceOf(AlarmDotComError)
    expect(err.message).toContain('500')
    expect(err.message).toContain('/web/api/x')
    expect(err.message).toContain('boom')
    expect(err.message).not.toContain('[object Object]')
    expect(err.status).toBe(500)
    expect(err.url).toBe('https://www.alarm.com/web/api/x')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/api/errors.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/api/types.ts**

```ts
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
```

- [ ] **Step 4: Write src/api/errors.ts**

```ts
import type { JsonApiError, OtpMethod } from './types.js'

export interface ErrorContext {
  status?: number
  url?: string
  code?: number
  detail?: string
}

export class AlarmDotComError extends Error {
  readonly status?: number
  readonly url?: string
  readonly code?: number
  readonly detail?: string

  constructor(message: string, context: ErrorContext = {}) {
    super(message)
    this.name = new.target.name
    this.status = context.status
    this.url = context.url
    this.code = context.code
    this.detail = context.detail
  }
}

export class InvalidCredentialsError extends AlarmDotComError {}
export class AccountLockedError extends AlarmDotComError {}
export class MfaSetupRequiredError extends AlarmDotComError {}
export class InvalidOtpError extends AlarmDotComError {}
export class SessionExpiredError extends AlarmDotComError {}
export class NotAuthorizedError extends AlarmDotComError {}
export class RateLimitedError extends AlarmDotComError {}
export class ValidationError extends AlarmDotComError {}
export class UnexpectedResponseError extends AlarmDotComError {}

export class OtpRequiredError extends AlarmDotComError {
  readonly methods: OtpMethod[]
  readonly maskedEmail?: string
  readonly maskedPhone?: string

  constructor(
    message: string,
    options: { methods?: OtpMethod[], maskedEmail?: string, maskedPhone?: string } & ErrorContext = {},
  ) {
    super(message, options)
    this.methods = options.methods ?? []
    this.maskedEmail = options.maskedEmail
    this.maskedPhone = options.maskedPhone
  }
}

function firstError(body: unknown): JsonApiError | undefined {
  if (!body || typeof body !== 'object') {
    return undefined
  }
  const errors = (body as { errors?: unknown }).errors
  if (!Array.isArray(errors) || errors.length === 0) {
    return undefined
  }
  const first = errors[0]
  return first && typeof first === 'object' ? first as JsonApiError : undefined
}

function describe(status: number, url: string, detail?: string): string {
  const path = (() => {
    try {
      return new URL(url).pathname
    } catch {
      return url
    }
  })()
  return `Alarm.com responded ${status} for ${path}${detail ? `: ${detail}` : ''}`
}

export function errorFromResponse(status: number, url: string, body: unknown): AlarmDotComError {
  const first = firstError(body)
  const code = first?.code ?? (first?.status ? Number(first.status) : undefined) ?? status
  const detail = first?.detail ?? first?.title
  const context: ErrorContext = { status, url, code, detail }
  const message = describe(status, url, detail)

  switch (code) {
    case 401:
    case 403:
      return new SessionExpiredError(message, context)
    case 406:
    case 423:
      return new NotAuthorizedError(message, context)
    case 409:
      return new OtpRequiredError(message, context)
    case 422:
      return new ValidationError(message, context)
    case 429:
      return new RateLimitedError(message, context)
    default:
      return new AlarmDotComError(message, context)
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/api/errors.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 6: Commit**

```bash
git add src/api/errors.ts src/api/types.ts test/api/errors.test.ts
git commit -m "feat(api): add typed errors and domain types"
```

---

### Task 3: HttpSession with cookie jar and error mapping

**Files:**
- Create: `src/api/http.ts`
- Create: `test/helpers/fake-fetch.ts`
- Create: `test/api/http.test.ts`

**Interfaces:**
- Produces:
  - `type FetchLike = (input: string, init?: RequestInit) => Promise<Response>`
  - `class HttpSession { constructor(options: HttpSessionOptions); readonly baseUrl: string; get ajaxKey(): string | undefined; getCookie(name: string): string | undefined; setCookie(name: string, value: string): void; reset(): void; onCookieChange(name: string, listener: (value: string) => void): void; request(path: string, options?: RequestOptions): Promise<HttpResponse> }`
  - `interface HttpSessionOptions { fetch?: FetchLike; userAgent: string; logger?: Logger; baseUrl?: string; timeoutMs?: number }`
  - `interface RequestOptions { method?: 'GET' | 'POST'; accept?: 'jsonapi' | 'json' | 'html'; json?: unknown; form?: Record<string, string>; redirect?: 'follow' | 'manual'; headers?: Record<string, string> }`
  - `interface HttpResponse { status: number; url: string; headers: Headers; text: string; body: unknown }`
  - Test helper: `createFakeFetch(routes: FakeRoute[]): { fetch: FetchLike; calls: FakeCall[] }`.

- [ ] **Step 1: Write test/helpers/fake-fetch.ts**

```ts
export interface FakeRequest {
  url: URL
  method: string
  headers: Headers
  body: string
}

export interface FakeReply {
  status?: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
  setCookie?: string[]
}

export interface FakeRoute {
  method?: 'GET' | 'POST'
  path: string | RegExp
  reply: FakeReply | ((req: FakeRequest) => FakeReply | Promise<FakeReply>)
}

export interface FakeCall extends FakeRequest {
  status: number
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function matches(route: FakeRoute, req: FakeRequest): boolean {
  if (route.method && route.method !== req.method) {
    return false
  }
  const target = req.url.pathname
  return typeof route.path === 'string' ? target === route.path : route.path.test(target)
}

export function createFakeFetch(routes: FakeRoute[]): { fetch: FetchLike, calls: FakeCall[], routes: FakeRoute[] } {
  const calls: FakeCall[] = []
  const fetch: FetchLike = async (input, init = {}) => {
    const req: FakeRequest = {
      url: new URL(input),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: new Headers(init.headers as HeadersInit),
      body: typeof init.body === 'string' ? init.body : init.body ? String(init.body) : '',
    }
    const route = routes.find(r => matches(r, req))
    if (!route) {
      throw new Error(`fake-fetch: no route for ${req.method} ${req.url.pathname}`)
    }
    const reply = typeof route.reply === 'function' ? await route.reply(req) : route.reply
    const status = reply.status ?? 200
    const headers = new Headers(reply.headers ?? {})
    for (const cookie of reply.setCookie ?? []) {
      headers.append('set-cookie', cookie)
    }
    let text = reply.text ?? ''
    if (reply.json !== undefined) {
      text = JSON.stringify(reply.json)
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/vnd.api+json')
      }
    }
    calls.push({ ...req, status })
    return new Response(status === 204 || status === 302 ? null : text, { status, headers })
  }
  return { fetch, calls, routes }
}
```

- [ ] **Step 2: Write the failing tests**

`test/api/http.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { NotAuthorizedError, OtpRequiredError, SessionExpiredError } from '../../src/api/errors.js'
import { HttpSession } from '../../src/api/http.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'

function session(routes: Parameters<typeof createFakeFetch>[0]) {
  const fake = createFakeFetch(routes)
  const http = new HttpSession({ fetch: fake.fetch, userAgent: 'test/1.0', timeoutMs: 1000 })
  return { http, ...fake }
}

describe('HttpSession', () => {
  it('sends JSON:API headers, user agent, and referer on /web/api calls', async () => {
    const { http, calls } = session([{ path: '/web/api/identities', reply: { json: { data: [] } } }])
    const res = await http.request('/web/api/identities', { accept: 'jsonapi' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ data: [] })
    const req = calls[0]
    expect(req.headers.get('accept')).toBe('application/vnd.api+json')
    expect(req.headers.get('user-agent')).toBe('test/1.0')
    expect(req.headers.get('referer')).toBe('https://www.alarm.com/web/system/home')
    expect(req.headers.has('ajaxrequestuniquekey')).toBe(false)
  })

  it('stores cookies and sends afg as AjaxRequestUniqueKey on later calls', async () => {
    const { http, calls } = session([
      { path: '/a', reply: { text: 'ok', setCookie: ['afg=KEY123; path=/', 'ASP.NET_SessionId=s1; path=/; HttpOnly'] } },
      { path: '/web/api/b', reply: { json: { data: null } } },
    ])
    await http.request('/a', { accept: 'html' })
    expect(http.ajaxKey).toBe('KEY123')
    await http.request('/web/api/b')
    const cookie = calls[1].headers.get('cookie') ?? ''
    expect(cookie).toContain('afg=KEY123')
    expect(cookie).toContain('ASP.NET_SessionId=s1')
    expect(calls[1].headers.get('ajaxrequestuniquekey')).toBe('KEY123')
  })

  it('notifies listeners when a watched cookie changes value', async () => {
    const seen: string[] = []
    const { http } = session([
      { path: '/one', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T1; path=/'] } },
      { path: '/two', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T1; path=/'] } },
      { path: '/three', reply: { text: '', setCookie: ['twoFactorAuthenticationId=T2; path=/'] } },
    ])
    http.onCookieChange('twoFactorAuthenticationId', v => seen.push(v))
    await http.request('/one', { accept: 'html' })
    await http.request('/two', { accept: 'html' })
    await http.request('/three', { accept: 'html' })
    expect(seen).toEqual(['T1', 'T2'])
  })

  it('setCookie and reset keep the two-factor token but drop session cookies', async () => {
    const { http, calls } = session([
      { path: '/a', reply: { text: '', setCookie: ['ASP.NET_SessionId=s1; path=/'] } },
      { path: '/b', reply: { text: '' } },
    ])
    http.setCookie('twoFactorAuthenticationId', 'TOK')
    await http.request('/a', { accept: 'html' })
    http.reset()
    await http.request('/b', { accept: 'html' })
    const cookie = calls[1].headers.get('cookie') ?? ''
    expect(cookie).toContain('twoFactorAuthenticationId=TOK')
    expect(cookie).not.toContain('ASP.NET_SessionId')
  })

  it('encodes form bodies and JSON bodies', async () => {
    const { http, calls } = session([
      { method: 'POST', path: '/form', reply: { text: '' } },
      { method: 'POST', path: '/json', reply: { json: {} } },
    ])
    await http.request('/form', { method: 'POST', form: { 'a b': '1&2', 'ctl00$x': 'y' }, accept: 'html' })
    expect(calls[0].headers.get('content-type')).toBe('application/x-www-form-urlencoded; charset=UTF-8')
    expect(calls[0].body).toBe('a+b=1%262&ctl00%24x=y')
    await http.request('/json', { method: 'POST', json: { code: '123' } })
    expect(calls[1].headers.get('content-type')).toBe('application/json; charset=UTF-8')
    expect(calls[1].body).toBe('{"code":"123"}')
  })

  it('follows redirects itself so cookies on intermediate hops are kept', async () => {
    const { http, calls } = session([
      { path: '/login', reply: { status: 302, headers: { location: '/login.aspx' }, setCookie: ['hop=1; path=/'] } },
      { path: '/login.aspx', reply: { text: '<html/>', headers: { 'content-type': 'text/html' } } },
    ])
    const res = await http.request('/login', { accept: 'html', redirect: 'follow' })
    expect(res.status).toBe(200)
    expect(res.url).toBe('https://www.alarm.com/login.aspx')
    expect(calls[1].headers.get('cookie')).toContain('hop=1')
  })

  it('returns the 302 untouched in manual redirect mode', async () => {
    const { http } = session([
      { method: 'POST', path: '/web/Default.aspx', reply: { status: 302, headers: { location: '/web/Default.aspx?m=login_fail' } } },
    ])
    const res = await http.request('/web/Default.aspx', { method: 'POST', form: {}, redirect: 'manual', accept: 'html' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/web/Default.aspx?m=login_fail')
  })

  it('maps HTTP errors and JSON:API error bodies to typed errors', async () => {
    const { http } = session([
      { path: '/web/api/forbidden', reply: { status: 403, json: { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] } } },
      { path: '/web/api/otp', reply: { status: 200, json: { errors: [{ code: 409 }] } } },
      { path: '/web/api/locked', reply: { status: 423, json: { errors: [{ code: 423 }] } } },
      { path: '/web/api/emptyErrors', reply: { json: { value: 1, errors: [] } } },
    ])
    await expect(http.request('/web/api/forbidden')).rejects.toBeInstanceOf(SessionExpiredError)
    await expect(http.request('/web/api/otp')).rejects.toBeInstanceOf(OtpRequiredError)
    await expect(http.request('/web/api/locked')).rejects.toBeInstanceOf(NotAuthorizedError)
    await expect(http.request('/web/api/emptyErrors', { accept: 'json' })).resolves.toMatchObject({ body: { value: 1 } })
  })

  it('treats an API redirect to the login page as an expired session', async () => {
    const { http } = session([
      { path: '/web/api/expired', reply: { status: 302, headers: { location: '/login?ReturnUrl=%2fweb%2fapi%2fexpired' } } },
    ])
    await expect(http.request('/web/api/expired')).rejects.toBeInstanceOf(SessionExpiredError)
  })

  it('never logs cookie or ajax key values at debug', async () => {
    const lines: string[] = []
    const fake = createFakeFetch([{ path: '/web/api/x', reply: { json: { data: null }, setCookie: ['afg=SECRETKEY; path=/'] } }])
    const http = new HttpSession({
      fetch: fake.fetch,
      userAgent: 'test',
      logger: { debug: m => lines.push(m), info: () => {}, warn: () => {}, error: () => {} },
    })
    await http.request('/web/api/x')
    await http.request('/web/api/x')
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain('SECRETKEY')
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/api/http.test.ts`
Expected: FAIL, `../../src/api/http.js` not found.

- [ ] **Step 4: Write src/api/http.ts**

```ts
import type { Logger } from './types.js'
import { Cookie, CookieJar } from 'tough-cookie'
import { errorFromResponse, SessionExpiredError, UnexpectedResponseError } from './errors.js'
import { silentLogger } from './types.js'

export const DEFAULT_BASE_URL = 'https://www.alarm.com'
export const TWO_FACTOR_COOKIE = 'twoFactorAuthenticationId'
const AFG_COOKIE = 'afg'
const MAX_REDIRECTS = 5

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface HttpSessionOptions {
  fetch?: FetchLike
  userAgent: string
  logger?: Logger
  baseUrl?: string
  timeoutMs?: number
}

export type AcceptKind = 'jsonapi' | 'json' | 'html'

export interface RequestOptions {
  method?: 'GET' | 'POST'
  accept?: AcceptKind
  json?: unknown
  form?: Record<string, string>
  redirect?: 'follow' | 'manual'
  headers?: Record<string, string>
}

export interface HttpResponse {
  status: number
  url: string
  headers: Headers
  text: string
  body: unknown
}

const ACCEPT_HEADER: Record<AcceptKind, string> = {
  jsonapi: 'application/vnd.api+json',
  json: 'application/json',
  html: 'text/html,application/xhtml+xml,application/xml',
}

export class HttpSession {
  readonly baseUrl: string
  private jar = new CookieJar()
  private readonly fetchImpl: FetchLike
  private readonly userAgent: string
  private readonly logger: Logger
  private readonly timeoutMs: number
  private readonly listeners = new Map<string, Array<(value: string) => void>>()
  private readonly lastSeen = new Map<string, string>()

  constructor(options: HttpSessionOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.userAgent = options.userAgent
    this.logger = options.logger ?? silentLogger
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  get ajaxKey(): string | undefined {
    return this.getCookie(AFG_COOKIE)
  }

  getCookie(name: string): string | undefined {
    return this.jar.getCookiesSync(this.baseUrl).find(c => c.key === name)?.value
  }

  setCookie(name: string, value: string): void {
    const cookie = new Cookie({ key: name, value, domain: new URL(this.baseUrl).hostname, path: '/' })
    this.jar.setCookieSync(cookie, this.baseUrl)
    this.lastSeen.set(name, value)
  }

  /** Drop all session cookies but keep the trusted-device token. */
  reset(): void {
    const token = this.getCookie(TWO_FACTOR_COOKIE)
    this.jar = new CookieJar()
    this.lastSeen.clear()
    if (token) {
      this.setCookie(TWO_FACTOR_COOKIE, token)
    }
  }

  onCookieChange(name: string, listener: (value: string) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
  }

  async request(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const method = options.method ?? 'GET'
    let url = path.startsWith('http') ? path : `${this.baseUrl}${path}`
    let currentMethod = method
    let body = this.encodeBody(options)

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers = this.buildHeaders(url, currentMethod, options, body)
      const response = await this.fetchImpl(url, {
        method: currentMethod,
        headers,
        body: currentMethod === 'GET' ? undefined : body?.payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      this.storeCookies(response, url)
      this.logger.debug(`${currentMethod} ${new URL(url).pathname} -> ${response.status}`)

      const isRedirect = response.status >= 300 && response.status < 400 && response.headers.has('location')
      if (isRedirect && (options.redirect ?? 'follow') === 'follow') {
        const location = new URL(response.headers.get('location')!, url).toString()
        if (url.includes('/web/api/') && /\/login/i.test(new URL(location).pathname)) {
          throw new SessionExpiredError(`Alarm.com redirected an API call to the login page`, { status: response.status, url })
        }
        url = location
        if (response.status === 303 || currentMethod === 'POST') {
          currentMethod = 'GET'
          body = undefined
        }
        continue
      }

      const text = response.status === 204 || isRedirect ? '' : await response.text()
      const parsed = parseJson(response.headers.get('content-type'), text)
      const failed = response.status >= 400 || hasErrors(parsed)
      if (failed) {
        throw errorFromResponse(response.status, url, parsed)
      }
      return { status: response.status, url, headers: response.headers, text, body: parsed }
    }
    throw new UnexpectedResponseError(`Too many redirects starting at ${path}`, { url })
  }

  private encodeBody(options: RequestOptions): { payload: string, contentType: string } | undefined {
    if (options.form) {
      return { payload: new URLSearchParams(options.form).toString(), contentType: 'application/x-www-form-urlencoded; charset=UTF-8' }
    }
    if (options.json !== undefined) {
      return { payload: JSON.stringify(options.json), contentType: 'application/json; charset=UTF-8' }
    }
    return undefined
  }

  private buildHeaders(url: string, method: string, options: RequestOptions, body?: { contentType: string }): Record<string, string> {
    const headers: Record<string, string> = {
      'Accept': ACCEPT_HEADER[options.accept ?? 'jsonapi'],
      'User-Agent': this.userAgent,
      'Connection': 'keep-alive',
      ...options.headers,
    }
    const cookie = this.jar.getCookieStringSync(url)
    if (cookie) {
      headers.Cookie = cookie
    }
    if (url.includes('/web/api/') || url.includes('/web/KeepAlive')) {
      headers.Referer = `${this.baseUrl}/web/system/home`
      const key = this.ajaxKey
      if (key) {
        headers.AjaxRequestUniqueKey = key
      }
    }
    if (body && method === 'POST') {
      headers['Content-Type'] = body.contentType
    }
    return headers
  }

  private storeCookies(response: Response, url: string): void {
    const raw = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    for (const header of raw) {
      const cookie = Cookie.parse(header)
      if (!cookie) {
        continue
      }
      try {
        this.jar.setCookieSync(cookie, url, { ignoreError: true })
      } catch {
        continue
      }
      const listeners = this.listeners.get(cookie.key)
      if (listeners && this.lastSeen.get(cookie.key) !== cookie.value) {
        this.lastSeen.set(cookie.key, cookie.value)
        for (const listener of listeners) {
          listener(cookie.value)
        }
      }
    }
  }
}

function parseJson(contentType: string | null, text: string): unknown {
  if (!text || !contentType || !/json/i.test(contentType)) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function hasErrors(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return false
  }
  const errors = (body as { errors?: unknown }).errors
  return Array.isArray(errors) && errors.length > 0
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run test/api/http.test.ts && npm run lint`
Expected: PASS (10 tests), lint clean. If tough-cookie complains about a cookie whose `Domain` does not match the fake URL, the `ignoreError: true` option swallows it; the tests only use host-only cookies.

- [ ] **Step 6: Commit**

```bash
git add src/api/http.ts test/helpers/fake-fetch.ts test/api/http.test.ts
git commit -m "feat(api): add HttpSession with cookie jar, redirects, and error mapping"
```

---

### Task 4: Login page parser

**Files:**
- Create: `src/api/login-page.ts`
- Create: `test/fixtures/login.html`
- Create: `test/api/login-page.test.ts`

**Interfaces:**
- Produces: `interface LoginFormFields { viewState: string; viewStateGenerator: string; eventValidation: string; previousPage: string }`, `parseLoginForm(html: string): LoginFormFields` (throws `UnexpectedResponseError` when `__VIEWSTATE` is missing).

- [ ] **Step 1: Write the fixture**

`test/fixtures/login.html`:

```html
<!DOCTYPE html>
<html><head><title>Alarm.com Login</title></head>
<body>
<form name="aspnetForm" method="post" action="./login.aspx" id="aspnetForm">
<input type="hidden" name="__EVENTTARGET" id="__EVENTTARGET" value="" />
<input type="hidden" name="__EVENTARGUMENT" id="__EVENTARGUMENT" value="" />
<input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="/wEPDwUKMTIzNDU2Nzg5MGRk" />
<input type="hidden" name="__VIEWSTATEGENERATOR" id="__VIEWSTATEGENERATOR" value="CA0B0334" />
<input type="hidden" name="__PREVIOUSPAGE" id="__PREVIOUSPAGE" value="prev-page-token" />
<input type="hidden" name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="/wEdAAXvalidation" />
<input name="ctl00$ContentPlaceHolder1$loginform$txtUserName" type="text" id="ctl00_ContentPlaceHolder1_loginform_txtUserName" />
<input name="txtPassword" type="password" id="txtPassword" />
</form>
</body></html>
```

- [ ] **Step 2: Write the failing test**

`test/api/login-page.test.ts`:

```ts
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { UnexpectedResponseError } from '../../src/api/errors.js'
import { parseLoginForm } from '../../src/api/login-page.js'

const html = readFileSync(new URL('../fixtures/login.html', import.meta.url), 'utf8')

describe('parseLoginForm', () => {
  it('extracts the ASP.NET hidden fields by id', () => {
    expect(parseLoginForm(html)).toEqual({
      viewState: '/wEPDwUKMTIzNDU2Nzg5MGRk',
      viewStateGenerator: 'CA0B0334',
      eventValidation: '/wEdAAXvalidation',
      previousPage: 'prev-page-token',
    })
  })

  it('tolerates attribute order and a missing __PREVIOUSPAGE', () => {
    const reordered = '<input value="VS" id="__VIEWSTATE" type="hidden"><input id="__VIEWSTATEGENERATOR" value="G"><input id="__EVENTVALIDATION" value="EV">'
    expect(parseLoginForm(reordered)).toEqual({ viewState: 'VS', viewStateGenerator: 'G', eventValidation: 'EV', previousPage: '' })
  })

  it('throws UnexpectedResponseError when the page is not the login form', () => {
    expect(() => parseLoginForm('<html><body>Maintenance</body></html>')).toThrow(UnexpectedResponseError)
  })
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/api/login-page.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 4: Write src/api/login-page.ts**

```ts
import { UnexpectedResponseError } from './errors.js'

export interface LoginFormFields {
  viewState: string
  viewStateGenerator: string
  eventValidation: string
  previousPage: string
}

const INPUT_TAG = /<input\b[^>]*>/gi
const ATTRIBUTE = /([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g

function hiddenInputs(html: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const tag of html.match(INPUT_TAG) ?? []) {
    const attrs: Record<string, string> = {}
    for (const m of tag.matchAll(ATTRIBUTE)) {
      attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? ''
    }
    const key = attrs.id ?? attrs.name
    if (key) {
      result.set(key, attrs.value ?? '')
    }
  }
  return result
}

export function parseLoginForm(html: string): LoginFormFields {
  const inputs = hiddenInputs(html)
  const viewState = inputs.get('__VIEWSTATE')
  if (viewState === undefined) {
    throw new UnexpectedResponseError('Alarm.com login page did not contain the expected form (no __VIEWSTATE)')
  }
  return {
    viewState,
    viewStateGenerator: inputs.get('__VIEWSTATEGENERATOR') ?? '',
    eventValidation: inputs.get('__EVENTVALIDATION') ?? '',
    previousPage: inputs.get('__PREVIOUSPAGE') ?? '',
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run test/api/login-page.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 6: Commit**

```bash
git add src/api/login-page.ts test/fixtures/login.html test/api/login-page.test.ts
git commit -m "feat(api): parse ASP.NET login form fields"
```

---

### Task 5: Fixtures and JSON:API parsers

**Files:**
- Create: `test/fixtures/identities.json`, `test/fixtures/twofactor-trusted.json`, `test/fixtures/twofactor-untrusted.json`, `test/fixtures/twofactor-setup-required.json`, `test/fixtures/system.json`, `test/fixtures/partitions.json`, `test/fixtures/sensors.json`, `test/fixtures/water-sensors.json`
- Create: `test/helpers/fixtures.ts`
- Create: `src/api/parsers.ts`
- Create: `test/api/parsers.test.ts`

**Interfaces:**
- Produces: `parseIdentity(doc: unknown): Identity`, `parseTwoFactorStatus(doc: unknown): TwoFactorStatus`, `parseSystem(doc: unknown): SystemInfo`, `parsePartition(resource: JsonApiResource): Partition`, `parseSensor(resource: JsonApiResource, kind: SensorKind): Sensor`, `resourcesOf(doc: unknown): JsonApiResource[]`, `maskEmail(email: string): string`, `maskPhone(phone: string): string`.
- Test helper: `fixture<T = unknown>(name: string): T` reads `test/fixtures/<name>`.

- [ ] **Step 1: Write the fixtures**

`test/fixtures/identities.json`:

```json
{
  "data": [
    {
      "id": "15672471",
      "type": "identity/identity",
      "attributes": {
        "timezone": "America/Los_Angeles",
        "localizeTempUnitsToCelsius": false,
        "hasTroubleConditionsService": true,
        "applicationSessionProperties": {
          "shouldTimeout": true,
          "keepAliveUrl": "/web/KeepAlive.aspx",
          "enableKeepAlive": true,
          "logoutTimeoutMs": 900000,
          "inactivityWarningTimeoutMs": 780000
        }
      },
      "relationships": {
        "selectedSystem": { "data": { "id": "13276704", "type": "systems/system" } },
        "profile": { "data": { "id": "15672471", "type": "profile/profile" } }
      }
    }
  ],
  "included": [
    { "id": "15672471", "type": "profile/profile", "attributes": { "loginEmailAddress": "user@example.com" } }
  ],
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/twofactor-trusted.json`:

```json
{
  "data": {
    "id": 15672471,
    "type": "twoFactorAuthentication/twoFactorAuthentication",
    "attributes": {
      "smsMobileNumber": { "mobileNumber": "2065551234", "country": "1" },
      "email": "user@example.com",
      "currentDeviceName": "Homebridge (bridge)",
      "isCurrentDeviceTrusted": true,
      "selectedTypeOf2FA": 1,
      "enabledTwoFactorTypes": 1,
      "valid2FAPermissions": [1, 2, 4],
      "canReset2FA": false,
      "showSuggestedSetup": false,
      "canSkipSuggestedSetup": true
    }
  },
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/twofactor-untrusted.json`:

```json
{
  "data": {
    "id": 15672471,
    "type": "twoFactorAuthentication/twoFactorAuthentication",
    "attributes": {
      "smsMobileNumber": { "mobileNumber": "2065551234", "country": "1" },
      "email": "user@example.com",
      "currentDeviceName": "Unknown Device",
      "isCurrentDeviceTrusted": false,
      "selectedTypeOf2FA": 0,
      "enabledTwoFactorTypes": 3,
      "valid2FAPermissions": [1, 2, 4],
      "canReset2FA": false,
      "showSuggestedSetup": false,
      "canSkipSuggestedSetup": true
    }
  },
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/twofactor-setup-required.json`:

```json
{
  "data": {
    "id": 15672471,
    "type": "twoFactorAuthentication/twoFactorAuthentication",
    "attributes": {
      "email": "user@example.com",
      "isCurrentDeviceTrusted": false,
      "selectedTypeOf2FA": 0,
      "enabledTwoFactorTypes": 0,
      "showSuggestedSetup": true,
      "canSkipSuggestedSetup": false
    }
  },
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/system.json`:

```json
{
  "data": {
    "id": "13276704",
    "type": "systems/system",
    "attributes": {
      "description": "Home",
      "unitId": 103238342,
      "supportsSecureArming": false,
      "hasSnapShotCameras": false
    },
    "relationships": {
      "partitions": { "data": [{ "id": "103238342-1", "type": "devices/partition" }], "meta": { "count": "1" } },
      "sensors": {
        "data": [
          { "id": "103238342-2", "type": "devices/sensor" },
          { "id": "103238342-3", "type": "devices/sensor" },
          { "id": "103238342-4", "type": "devices/sensor" },
          { "id": "103238342-5", "type": "devices/sensor" }
        ],
        "meta": { "count": "4" }
      },
      "waterSensors": { "data": [{ "id": "103238342-9", "type": "devices/water-sensor" }], "meta": { "count": "1" } },
      "locks": { "data": [], "meta": { "count": "0" } },
      "cameras": { "data": [], "meta": { "count": "0" } }
    }
  },
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/partitions.json`:

```json
{
  "data": [
    {
      "id": "103238342-1",
      "type": "devices/partition",
      "attributes": {
        "description": "Home",
        "partitionId": 1,
        "state": 1,
        "desiredState": 1,
        "hasState": true,
        "isMalfunctioning": false,
        "hasActiveAlarm": false,
        "needsClearIssuesPrompt": false,
        "hideForceBypass": false,
        "canBypassSensorWhenArmed": true,
        "extendedArmingOptions": {
          "Disarmed": [],
          "ArmedStay": [0, 1, 2, 4],
          "ArmedAway": [0, 1, 2, 4],
          "ArmedNight": [0, 1, 2, 3, 4]
        },
        "invalidExtendedArmingOptions": { "ArmedStay": [], "ArmedAway": [], "ArmedNight": [] }
      },
      "relationships": {
        "system": { "data": { "id": "13276704", "type": "systems/system" } },
        "sensors": { "data": [{ "id": "103238342-2", "type": "devices/sensor" }] }
      }
    }
  ],
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/sensors.json`:

```json
{
  "data": [
    {
      "id": "103238342-2",
      "type": "devices/sensor",
      "attributes": { "description": "Front Door", "deviceType": 1, "state": 1, "openClosedStatus": 2, "isBypassed": false, "isMalfunctioning": false, "lowBattery": false, "criticalBattery": false, "batteryLevelNull": 100 }
    },
    {
      "id": "103238342-3",
      "type": "devices/sensor",
      "attributes": { "description": "Living Room Motion", "deviceType": 2, "state": 3, "isBypassed": false, "isMalfunctioning": false, "lowBattery": true, "criticalBattery": false, "batteryLevelNull": null }
    },
    {
      "id": "103238342-4",
      "type": "devices/sensor",
      "attributes": { "description": "Hall Smoke", "deviceType": 5, "state": 1, "isBypassed": false, "isMalfunctioning": true, "lowBattery": false, "criticalBattery": false, "batteryLevelNull": 80 }
    },
    {
      "id": "103238342-5",
      "type": "devices/sensor",
      "attributes": { "description": "Key Fob", "deviceType": 9, "state": 0, "isBypassed": false, "isMalfunctioning": false, "lowBattery": false, "criticalBattery": false, "batteryLevelNull": null }
    }
  ],
  "meta": { "transformer_version": "1.1" }
}
```

`test/fixtures/water-sensors.json`:

```json
{
  "data": [
    {
      "id": "103238342-9",
      "type": "devices/water-sensor",
      "attributes": { "description": "Laundry Leak", "deviceType": null, "state": 5, "isBypassed": false, "isMalfunctioning": false, "lowBattery": false, "criticalBattery": true, "batteryLevelNull": 5 }
    }
  ],
  "meta": { "transformer_version": "1.1" }
}
```

- [ ] **Step 2: Write test/helpers/fixtures.ts**

```ts
import { readFileSync } from 'node:fs'

export function fixture<T = unknown>(name: string): T {
  const text = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
  return name.endsWith('.json') ? JSON.parse(text) as T : text as unknown as T
}
```

- [ ] **Step 3: Write the failing tests**

`test/api/parsers.test.ts`:

```ts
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
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `npx vitest run test/api/parsers.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 5: Write src/api/parsers.ts**

```ts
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
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/api/parsers.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 7: Commit**

```bash
git add src/api/parsers.ts test/api/parsers.test.ts test/helpers/fixtures.ts test/fixtures
git commit -m "feat(api): add JSON:API parsers and recorded fixtures"
```

---

### Task 6: Client login flow

**Files:**
- Create: `src/api/client.ts`
- Create: `test/helpers/routes.ts`
- Create: `test/api/client-login.test.ts`

**Interfaces:**
- Produces:
  - `interface ClientOptions { username: string; password: string; twoFactorToken?: string; fetch?: FetchLike; logger?: Logger; userAgent?: string; baseUrl?: string; onTwoFactorTokenChange?: (token: string) => void }`
  - `class AlarmDotComClient extends EventEmitter { constructor(options: ClientOptions); readonly http: HttpSession; identity?: Identity; twoFactor?: TwoFactorStatus; get isLoggedIn(): boolean; login(): Promise<LoginResult> }`
  - Test helper: `standardRoutes(overrides?: Partial<StandardRouteOptions>): FakeRoute[]` where `StandardRouteOptions = { twoFactor: 'trusted' | 'untrusted' | 'setup'; loginRedirect: string }`, plus `LOGIN_PATH = '/web/Default.aspx'`, `TWO_FACTOR_PATH` regex.

- [ ] **Step 1: Write test/helpers/routes.ts**

```ts
import type { FakeRoute } from './fake-fetch.js'
import { fixture } from './fixtures.js'

export const LOGIN_PATH = '/web/Default.aspx'
export const TWO_FACTOR_PATH = /^\/web\/api\/engines\/twoFactorAuthentication\/twoFactorAuthentications\/15672471$/

export interface StandardRouteOptions {
  twoFactor: 'trusted' | 'untrusted' | 'setup'
  loginRedirect: string
  sessionCookies: string[]
}

export function standardRoutes(overrides: Partial<StandardRouteOptions> = {}): FakeRoute[] {
  const opts: StandardRouteOptions = {
    twoFactor: 'trusted',
    loginRedirect: '/web/system/home',
    sessionCookies: ['afg=AFGKEY; path=/', 'ASP.NET_SessionId=sess1; path=/; HttpOnly'],
    ...overrides,
  }
  const twoFactorFixture = {
    trusted: 'twofactor-trusted.json',
    untrusted: 'twofactor-untrusted.json',
    setup: 'twofactor-setup-required.json',
  }[opts.twoFactor]

  return [
    { method: 'GET', path: '/login', reply: { text: fixture<string>('login.html'), headers: { 'content-type': 'text/html' }, setCookie: ['ASP.NET_SessionId=pre; path=/'] } },
    { method: 'POST', path: LOGIN_PATH, reply: { status: 302, headers: { location: opts.loginRedirect }, setCookie: opts.sessionCookies } },
    { method: 'GET', path: '/web/api/identities', reply: { json: fixture('identities.json') } },
    { method: 'GET', path: TWO_FACTOR_PATH, reply: { json: fixture(twoFactorFixture) } },
    { method: 'GET', path: '/web/api/systems/systems/13276704', reply: { json: fixture('system.json') } },
    { method: 'GET', path: '/web/api/devices/partitions', reply: { json: fixture('partitions.json') } },
    { method: 'GET', path: '/web/api/devices/sensors', reply: { json: fixture('sensors.json') } },
    { method: 'GET', path: '/web/api/devices/waterSensors', reply: { json: fixture('water-sensors.json') } },
  ]
}
```

- [ ] **Step 2: Write the failing tests**

`test/api/client-login.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

function makeClient(routes = standardRoutes(), extra: Partial<ConstructorParameters<typeof AlarmDotComClient>[0]> = {}) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch, ...extra })
  return { client, ...fake }
}

describe('AlarmDotComClient.login', () => {
  it('scrapes the form, posts credentials, and loads identity and two-factor status', async () => {
    const { client, calls } = makeClient()
    const result = await client.login()
    expect(result.identity.identityId).toBe('15672471')
    expect(result.identity.systemId).toBe('13276704')
    expect(result.twoFactor.isCurrentDeviceTrusted).toBe(true)
    expect(client.isLoggedIn).toBe(true)

    const post = calls.find(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)!
    const form = new URLSearchParams(post.body)
    expect(form.get('__VIEWSTATE')).toBe('/wEPDwUKMTIzNDU2Nzg5MGRk')
    expect(form.get('__VIEWSTATEGENERATOR')).toBe('CA0B0334')
    expect(form.get('__EVENTVALIDATION')).toBe('/wEdAAXvalidation')
    expect(form.get('__PREVIOUSPAGE')).toBe('prev-page-token')
    expect(form.get('IsFromNewSite')).toBe('1')
    expect(form.get('ctl00$ContentPlaceHolder1$loginform$txtUserName')).toBe('user@example.com')
    expect(form.get('txtPassword')).toBe('pw')
    expect(form.get('__EVENTTARGET')).toBe('')

    const identities = calls.find(c => c.url.pathname === '/web/api/identities')!
    expect(identities.headers.get('ajaxrequestuniquekey')).toBe('AFGKEY')
  })

  it('sends the stored two-factor token as a cookie on the credential post', async () => {
    const { client, calls } = makeClient(standardRoutes(), { twoFactorToken: 'TRUSTED123' })
    await client.login()
    const post = calls.find(c => c.method === 'POST')!
    expect(post.headers.get('cookie')).toContain('twoFactorAuthenticationId=TRUSTED123')
  })

  it('throws InvalidCredentialsError on the login_fail redirect and never retries', async () => {
    const { client, calls } = makeClient(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    await expect(client.login()).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
    expect(client.isLoggedIn).toBe(false)
  })

  it('throws AccountLockedError on the LockedOut redirect', async () => {
    const { client } = makeClient(standardRoutes({ loginRedirect: '/web/Default.aspx?m=LockedOut' }))
    await expect(client.login()).rejects.toBeInstanceOf(AccountLockedError)
  })

  it('throws OtpRequiredError with enabled methods when the device is not trusted', async () => {
    const { client } = makeClient(standardRoutes({ twoFactor: 'untrusted' }))
    const err = await client.login().catch(e => e)
    expect(err).toBeInstanceOf(OtpRequiredError)
    expect((err as OtpRequiredError).methods).toEqual([OtpMethod.App, OtpMethod.Sms])
    expect((err as OtpRequiredError).maskedPhone).toBe('***-***-1234')
    expect(client.identity?.identityId).toBe('15672471')
    expect(client.isLoggedIn).toBe(false)
  })

  it('throws MfaSetupRequiredError when Alarm.com is nagging to enable 2FA', async () => {
    const { client } = makeClient(standardRoutes({ twoFactor: 'setup' }))
    await expect(client.login()).rejects.toBeInstanceOf(MfaSetupRequiredError)
  })

  it('reports rotated two-factor tokens through onTwoFactorTokenChange', async () => {
    const seen: string[] = []
    const routes = standardRoutes({ sessionCookies: ['afg=AFGKEY; path=/', 'twoFactorAuthenticationId=ROTATED; path=/'] })
    const { client } = makeClient(routes, { twoFactorToken: 'OLD', onTwoFactorTokenChange: t => seen.push(t) })
    await client.login()
    expect(seen).toEqual(['ROTATED'])
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/api/client-login.test.ts`
Expected: FAIL, `client.js` not found.

- [ ] **Step 4: Write src/api/client.ts (login only; later tasks extend this file)**

```ts
import type { FetchLike } from './http.js'
import type { Identity, Logger, LoginResult, TwoFactorStatus } from './types.js'
import { EventEmitter } from 'node:events'
import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError } from './errors.js'
import { HttpSession, TWO_FACTOR_COOKIE } from './http.js'
import { parseLoginForm } from './login-page.js'
import { parseIdentity, parseTwoFactorStatus } from './parsers.js'
import { silentLogger } from './types.js'

export interface ClientOptions {
  username: string
  password: string
  twoFactorToken?: string
  fetch?: FetchLike
  logger?: Logger
  userAgent?: string
  baseUrl?: string
  onTwoFactorTokenChange?: (token: string) => void
}

export const LOGIN_PAGE_PATH = '/login'
export const LOGIN_POST_PATH = '/web/Default.aspx'
export const IDENTITIES_PATH = '/web/api/identities'

export function twoFactorPath(identityId: string): string {
  return `/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/${identityId}`
}

export class AlarmDotComClient extends EventEmitter {
  readonly http: HttpSession
  identity?: Identity
  twoFactor?: TwoFactorStatus
  protected readonly logger: Logger
  protected readonly options: ClientOptions
  private loggedIn = false

  constructor(options: ClientOptions) {
    super()
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.http = new HttpSession({
      fetch: options.fetch,
      userAgent: options.userAgent ?? 'homebridge-alarm-dot-com',
      logger: this.logger,
      baseUrl: options.baseUrl,
    })
    if (options.twoFactorToken) {
      this.http.setCookie(TWO_FACTOR_COOKIE, options.twoFactorToken)
    }
    this.http.onCookieChange(TWO_FACTOR_COOKIE, (token) => {
      this.logger.debug('Alarm.com issued a new trusted-device token')
      options.onTwoFactorTokenChange?.(token)
    })
  }

  get isLoggedIn(): boolean {
    return this.loggedIn
  }

  /**
   * Full login: scrape form, post credentials, load identity, check two-factor state.
   * Throws InvalidCredentialsError, AccountLockedError, MfaSetupRequiredError, OtpRequiredError.
   */
  async login(): Promise<LoginResult> {
    this.loggedIn = false
    this.http.reset()

    const page = await this.http.request(LOGIN_PAGE_PATH, { accept: 'html', redirect: 'follow' })
    const form = parseLoginForm(page.text)

    const post = await this.http.request(LOGIN_POST_PATH, {
      method: 'POST',
      accept: 'html',
      redirect: 'manual',
      form: {
        '__EVENTTARGET': '',
        '__EVENTARGUMENT': '',
        '__VIEWSTATEENCRYPTED': '',
        '__VIEWSTATE': form.viewState,
        '__VIEWSTATEGENERATOR': form.viewStateGenerator,
        '__EVENTVALIDATION': form.eventValidation,
        '__PREVIOUSPAGE': form.previousPage,
        'IsFromNewSite': '1',
        'ctl00$ContentPlaceHolder1$loginform$txtUserName': this.options.username,
        'txtPassword': this.options.password,
      },
    })
    const location = post.headers.get('location') ?? ''
    if (/m=login_fail/i.test(location)) {
      throw new InvalidCredentialsError('Alarm.com rejected the username or password', { status: post.status, url: post.url })
    }
    if (/m=LockedOut/i.test(location)) {
      throw new AccountLockedError('Alarm.com has temporarily locked this account after too many failed logins', { status: post.status, url: post.url })
    }

    const identities = await this.http.request(IDENTITIES_PATH)
    this.identity = parseIdentity(identities.body)

    const twoFactorDoc = await this.http.request(twoFactorPath(this.identity.identityId))
    this.twoFactor = parseTwoFactorStatus(twoFactorDoc.body)

    if (this.twoFactor.showSuggestedSetup) {
      throw new MfaSetupRequiredError('Alarm.com requires two-factor authentication to be enabled on this account before it can be used')
    }
    if (this.twoFactor.enabledMethods.length > 0 && !this.twoFactor.isCurrentDeviceTrusted) {
      throw new OtpRequiredError('Alarm.com requires a one-time verification code for this device', {
        methods: this.twoFactor.enabledMethods,
        maskedEmail: this.twoFactor.maskedEmail,
        maskedPhone: this.twoFactor.maskedPhone,
      })
    }

    this.loggedIn = true
    this.logger.info(`Signed in to Alarm.com as ${this.options.username}`)
    return { identity: this.identity, twoFactor: this.twoFactor }
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run test/api/client-login.test.ts && npm run lint`
Expected: PASS (7 tests), lint clean.

- [ ] **Step 6: Commit**

```bash
git add src/api/client.ts test/helpers/routes.ts test/api/client-login.test.ts
git commit -m "feat(api): implement Alarm.com login with two-factor detection"
```

---

### Task 7: MFA enrollment (request, verify, trust)

**Files:**
- Modify: `src/api/client.ts`
- Create: `test/fixtures/otp-ok.json`, `test/fixtures/otp-invalid.json`
- Create: `test/api/client-mfa.test.ts`

**Interfaces:**
- Produces on `AlarmDotComClient`: `requestOtp(method: OtpMethod): Promise<void>`, `verifyOtp(code: string, method: OtpMethod): Promise<void>` (throws `InvalidOtpError`), `trustDevice(deviceName: string): Promise<string>` (returns the token and marks the client logged in), `completeLoginAfterOtp(): Promise<LoginResult>`.

- [ ] **Step 1: Write fixtures**

`test/fixtures/otp-ok.json`:

```json
{ "value": { "deviceName": "Homebridge (bridge)" }, "metaData": {}, "errors": [], "validationErrors": [], "processingErrors": [] }
```

`test/fixtures/otp-invalid.json`:

```json
{
  "metaData": {},
  "errors": [{ "status": "422", "detail": "The entered verification code is invalid.", "code": 422, "source": { "pointer": "data/attributes/twoFactorError" } }],
  "hasErrors": true,
  "validationErrors": [{ "status": "422", "detail": "The entered verification code is invalid.", "code": 422 }],
  "isValidationErrorResponse": true,
  "processingErrors": []
}
```

- [ ] **Step 2: Write the failing tests**

`test/api/client-mfa.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { AlarmDotComError, InvalidOtpError, OtpRequiredError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'

function mfaRoutes(opts: { validCode?: string } = {}) {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaSms`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaEmail`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    {
      method: 'POST',
      path: `${BASE}/verifyTwoFactorCode`,
      reply: (req) => {
        const body = JSON.parse(req.body) as { code: string }
        return body.code === (opts.validCode ?? '123456')
          ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } }
          : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } }
      },
    },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/; expires=Fri, 31 Dec 2099 00:00:00 GMT'] } },
  )
  return routes
}

async function untrustedClient(routes = mfaRoutes()) {
  const fake = createFakeFetch(routes)
  const seen: string[] = []
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch, onTwoFactorTokenChange: t => seen.push(t) })
  await expect(client.login()).rejects.toBeInstanceOf(OtpRequiredError)
  return { client, seen, ...fake }
}

describe('MFA enrollment', () => {
  it('requests a code via SMS or email and is a no-op for app', async () => {
    const { client, calls } = await untrustedClient()
    await client.requestOtp(OtpMethod.Sms)
    await client.requestOtp(OtpMethod.Email)
    await client.requestOtp(OtpMethod.App)
    const posts = calls.filter(c => c.method === 'POST' && c.url.pathname.startsWith(BASE)).map(c => c.url.pathname.slice(BASE.length))
    expect(posts).toEqual(['/sendTwoFactorAuthenticationCodeViaSms', '/sendTwoFactorAuthenticationCodeViaEmail'])
    expect(calls.at(-1)!.headers.get('accept')).toBe('application/json')
  })

  it('verifies a code with the method type and rejects wrong codes', async () => {
    const { client, calls } = await untrustedClient()
    await expect(client.verifyOtp('000000', OtpMethod.App)).rejects.toBeInstanceOf(InvalidOtpError)
    await client.verifyOtp('123456', OtpMethod.App)
    const verify = calls.filter(c => c.url.pathname.endsWith('/verifyTwoFactorCode'))
    expect(JSON.parse(verify[1].body)).toEqual({ code: '123456', typeOf2FA: 1 })
  })

  it('trusts the device, returns the token, notifies the listener, and completes login', async () => {
    const { client, seen, calls } = await untrustedClient()
    await client.verifyOtp('123456', OtpMethod.App)
    const token = await client.trustDevice('Homebridge (test)')
    expect(token).toBe('NEWTOKEN')
    expect(seen).toEqual(['NEWTOKEN'])
    const trust = calls.find(c => c.url.pathname.endsWith('/trustTwoFactorDevice'))!
    expect(JSON.parse(trust.body)).toEqual({ deviceName: 'Homebridge (test)' })
    expect(client.isLoggedIn).toBe(true)
  })

  it('refuses enrollment calls before login has produced an identity', async () => {
    const fake = createFakeFetch([])
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    await expect(client.requestOtp(OtpMethod.Sms)).rejects.toBeInstanceOf(AlarmDotComError)
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/api/client-mfa.test.ts`
Expected: FAIL, `requestOtp` is not a function.

- [ ] **Step 4: Add enrollment methods to src/api/client.ts**

Add `InvalidOtpError`, `ValidationError`, `AlarmDotComError`, and `UnexpectedResponseError` to the errors import, add `OtpMethod` to the types import (as a value import: `import { OtpMethod, silentLogger } from './types.js'`), then add inside the class after `login()`:

```ts
  private requireIdentity(): Identity {
    if (!this.identity) {
      throw new AlarmDotComError('Not signed in: call login() first')
    }
    return this.identity
  }

  /** Ask Alarm.com to send a code. No-op for authenticator apps. */
  async requestOtp(method: OtpMethod): Promise<void> {
    const identity = this.requireIdentity()
    const suffix = method === OtpMethod.Sms
      ? 'sendTwoFactorAuthenticationCodeViaSms'
      : method === OtpMethod.Email ? 'sendTwoFactorAuthenticationCodeViaEmail' : undefined
    if (!suffix) {
      return
    }
    await this.http.request(`${twoFactorPath(identity.identityId)}/${suffix}`, { method: 'POST', accept: 'json', json: {} })
  }

  async verifyOtp(code: string, method: OtpMethod): Promise<void> {
    const identity = this.requireIdentity()
    try {
      await this.http.request(`${twoFactorPath(identity.identityId)}/verifyTwoFactorCode`, {
        method: 'POST',
        accept: 'json',
        json: { code, typeOf2FA: method },
      })
    } catch (error) {
      if (error instanceof ValidationError) {
        throw new InvalidOtpError('Alarm.com did not accept that verification code', { status: error.status, url: error.url, detail: error.detail })
      }
      throw error
    }
  }

  /** Register this client as a trusted device. Returns the persistent token. */
  async trustDevice(deviceName: string): Promise<string> {
    const identity = this.requireIdentity()
    await this.http.request(`${twoFactorPath(identity.identityId)}/trustTwoFactorDevice`, {
      method: 'POST',
      accept: 'json',
      json: { deviceName },
    })
    const token = this.http.getCookie(TWO_FACTOR_COOKIE)
    if (!token) {
      throw new UnexpectedResponseError('Alarm.com accepted the device but did not return a trusted-device token')
    }
    await this.completeLoginAfterOtp()
    return token
  }

  /** Re-check two-factor status after enrollment and mark the session usable. */
  async completeLoginAfterOtp(): Promise<LoginResult> {
    const identity = this.requireIdentity()
    const doc = await this.http.request(twoFactorPath(identity.identityId))
    this.twoFactor = parseTwoFactorStatus(doc.body)
    this.loggedIn = true
    return { identity, twoFactor: this.twoFactor }
  }
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run test/api && npm run lint`
Expected: all api tests PASS, lint clean.

Note for the live smoke test later: the send-code endpoints are documented as taking no body. `json: {}` sends `{}` with a JSON content type, which ASP.NET accepts for the keep-alive endpoint; if Alarm.com answers 400 or 415 on `sendTwoFactorAuthenticationCodeViaSms`, change `requestOtp` to omit `json` (the `HttpSession` then sends no body and no `Content-Type`).

- [ ] **Step 6: Commit**

```bash
git add src/api/client.ts test/fixtures/otp-ok.json test/fixtures/otp-invalid.json test/api/client-mfa.test.ts
git commit -m "feat(api): add OTP request, verify, and trusted-device enrollment"
```

---

### Task 8: AuthStore for the trusted-device token

**Files:**
- Create: `src/api/auth-store.ts`
- Create: `test/api/auth-store.test.ts`

**Interfaces:**
- Produces: `interface StoredAuth { token: string; deviceName: string; enrolledAt: string; updatedAt: string }`, `class AuthStore { constructor(storagePath: string, now?: () => Date); readonly filePath: string; load(username: string): Promise<StoredAuth | undefined>; save(username: string, auth: { token: string; deviceName?: string }): Promise<StoredAuth>; remove(username: string): Promise<void> }`, `AUTH_DIR_NAME = 'homebridge-alarm-dot-com'`, `AUTH_FILE_NAME = 'auth.json'`.

- [ ] **Step 1: Write the failing tests**

`test/api/auth-store.test.ts`:

```ts
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AuthStore } from '../../src/api/auth-store.js'

let dir: string
let clock: Date

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'adc-auth-'))
  clock = new Date('2026-08-31T20:00:00Z')
})

afterEach(() => {
  // temp dirs are left for the OS to clean up; never use rm in this repo
})

function store() {
  return new AuthStore(dir, () => clock)
}

describe('AuthStore', () => {
  it('returns undefined when nothing is stored', async () => {
    await expect(store().load('user@example.com')).resolves.toBeUndefined()
  })

  it('saves and reloads a token with 0600 permissions and enrolledAt', async () => {
    const s = store()
    const saved = await s.save('user@example.com', { token: 'T1', deviceName: 'Homebridge (x)' })
    expect(saved).toEqual({ token: 'T1', deviceName: 'Homebridge (x)', enrolledAt: '2026-08-31T20:00:00.000Z', updatedAt: '2026-08-31T20:00:00.000Z' })
    expect(s.filePath).toBe(join(dir, 'homebridge-alarm-dot-com', 'auth.json'))
    const mode = (await stat(s.filePath)).mode & 0o777
    expect(mode).toBe(0o600)
    await expect(store().load('user@example.com')).resolves.toEqual(saved)
  })

  it('keeps enrolledAt and deviceName when only the token rotates', async () => {
    const s = store()
    await s.save('user@example.com', { token: 'T1', deviceName: 'Homebridge (x)' })
    clock = new Date('2026-09-01T00:00:00Z')
    const rotated = await s.save('user@example.com', { token: 'T2' })
    expect(rotated).toEqual({ token: 'T2', deviceName: 'Homebridge (x)', enrolledAt: '2026-08-31T20:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' })
  })

  it('stores accounts independently and removes one', async () => {
    const s = store()
    await s.save('a@example.com', { token: 'A' })
    await s.save('b@example.com', { token: 'B' })
    await s.remove('a@example.com')
    await expect(s.load('a@example.com')).resolves.toBeUndefined()
    await expect(s.load('b@example.com')).resolves.toMatchObject({ token: 'B' })
    const raw = JSON.parse(await readFile(s.filePath, 'utf8'))
    expect(raw.version).toBe(1)
  })

  it('treats a corrupt file as empty and overwrites it on save', async () => {
    const s = store()
    await s.save('a@example.com', { token: 'A' })
    await writeFile(s.filePath, '{not json', 'utf8')
    await expect(s.load('a@example.com')).resolves.toBeUndefined()
    await s.save('a@example.com', { token: 'A2' })
    await expect(s.load('a@example.com')).resolves.toMatchObject({ token: 'A2' })
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/api/auth-store.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/api/auth-store.ts**

```ts
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const AUTH_DIR_NAME = 'homebridge-alarm-dot-com'
export const AUTH_FILE_NAME = 'auth.json'

export interface StoredAuth {
  token: string
  deviceName: string
  enrolledAt: string
  updatedAt: string
}

interface AuthFile {
  version: 1
  accounts: Record<string, StoredAuth>
}

const EMPTY: AuthFile = { version: 1, accounts: {} }

export class AuthStore {
  readonly filePath: string
  private readonly now: () => Date

  constructor(storagePath: string, now: () => Date = () => new Date()) {
    this.filePath = join(storagePath, AUTH_DIR_NAME, AUTH_FILE_NAME)
    this.now = now
  }

  async load(username: string): Promise<StoredAuth | undefined> {
    const file = await this.read()
    return file.accounts[username]
  }

  async save(username: string, auth: { token: string, deviceName?: string }): Promise<StoredAuth> {
    const file = await this.read()
    const existing = file.accounts[username]
    const stamp = this.now().toISOString()
    const record: StoredAuth = {
      token: auth.token,
      deviceName: auth.deviceName ?? existing?.deviceName ?? 'Homebridge',
      enrolledAt: existing?.enrolledAt ?? stamp,
      updatedAt: stamp,
    }
    file.accounts[username] = record
    await this.write(file)
    return record
  }

  async remove(username: string): Promise<void> {
    const file = await this.read()
    if (username in file.accounts) {
      delete file.accounts[username]
      await this.write(file)
    }
  }

  private async read(): Promise<AuthFile> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as Partial<AuthFile>
      if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') {
        return { version: 1, accounts: { ...parsed.accounts } }
      }
      return { version: 1, accounts: {} }
    } catch {
      return { version: 1, accounts: { ...EMPTY.accounts } }
    }
  }

  private async write(file: AuthFile): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    await writeFile(this.filePath, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(this.filePath, 0o600)
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/api/auth-store.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/api/auth-store.ts test/api/auth-store.test.ts
git commit -m "feat(api): persist trusted-device tokens in auth.json"
```

---

### Task 9: Session upkeep and re-login on 401/403

**Files:**
- Modify: `src/api/client.ts`
- Create: `test/api/client-session.test.ts`

**Interfaces:**
- Produces on `AlarmDotComClient`: `ensureLoggedIn(): Promise<void>`, `withSession<T>(fn: () => Promise<T>): Promise<T>`, `startSessionUpkeep(): void`, `stopSessionUpkeep(): void`, `keepAlive(): Promise<void>`, `reloadContext(): Promise<void>`, `KEEP_ALIVE_INTERVAL_MS = 60_000`. Events: `'sessionRenewed'`, `'contextReloaded'`, `'upkeepError' (error: unknown)`.

- [ ] **Step 1: Write the failing tests**

`test/api/client-session.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { InvalidCredentialsError } from '../../src/api/errors.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function makeClient(routes = standardRoutes()) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch })
  return { client, ...fake }
}

describe('session upkeep', () => {
  it('shares one in-flight login between concurrent callers', async () => {
    const { client, calls } = makeClient()
    await Promise.all([client.ensureLoggedIn(), client.ensureLoggedIn(), client.ensureLoggedIn()])
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(1)
  })

  it('re-logs in once and retries the request after a 403', async () => {
    let forbiddenOnce = true
    const routes = standardRoutes()
    routes.push({
      path: '/web/api/thing',
      reply: () => {
        if (forbiddenOnce) {
          forbiddenOnce = false
          return { status: 403, json: { errors: [{ status: '403', detail: 'NotAllowed', code: 403 }] } }
        }
        return { json: { data: { id: '1', type: 'x', attributes: {} } } }
      },
    })
    const { client, calls } = makeClient(routes)
    const renewed = vi.fn()
    client.on('sessionRenewed', renewed)
    await client.login()
    const res = await client.withSession(() => client.http.request('/web/api/thing'))
    expect(res.status).toBe(200)
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(2)
    expect(renewed).toHaveBeenCalledTimes(1)
  })

  it('does not retry when the re-login itself fails with bad credentials', async () => {
    const routes = standardRoutes()
    let posts = 0
    routes[1] = {
      method: 'POST',
      path: LOGIN_PATH,
      reply: () => {
        posts++
        return posts === 1
          ? { status: 302, headers: { location: '/web/system/home' }, setCookie: ['afg=AFGKEY; path=/'] }
          : { status: 302, headers: { location: '/web/Default.aspx?m=login_fail' } }
      },
    }
    routes.push({ path: '/web/api/thing', reply: { status: 401 } })
    const { client } = makeClient(routes)
    await client.login()
    await expect(client.withSession(() => client.http.request('/web/api/thing'))).rejects.toBeInstanceOf(InvalidCredentialsError)
    expect(posts).toBe(2)
  })

  it('pings keep-alive every 60s and reloads context at the inactivity warning interval', async () => {
    const routes = standardRoutes()
    routes.push(
      { path: '/web/KeepAlive.aspx', reply: { text: 'OK', headers: { 'content-type': 'text/plain' } } },
      { method: 'POST', path: '/web/api/identities/15672471/reloadContext', reply: { json: { data: null } } },
    )
    const { client, calls } = makeClient(routes)
    const reloaded = vi.fn()
    client.on('contextReloaded', reloaded)
    await client.login()
    client.startSessionUpkeep()
    await vi.advanceTimersByTimeAsync(60_000)
    const keep = calls.filter(c => c.url.pathname === '/web/KeepAlive.aspx')
    expect(keep).toHaveLength(1)
    expect(keep[0].url.searchParams.get('timestamp')).toMatch(/^\d+$/)
    expect(keep[0].headers.get('ajaxrequestuniquekey')).toBe('AFGKEY')
    await vi.advanceTimersByTimeAsync(780_000 - 60_000)
    expect(calls.filter(c => c.url.pathname.endsWith('/reloadContext'))).toHaveLength(1)
    expect(JSON.parse(calls.find(c => c.url.pathname.endsWith('/reloadContext'))!.body)).toEqual({ included: [], meta: { transformer_version: '1.1' } })
    expect(reloaded).toHaveBeenCalledTimes(1)
    client.stopSessionUpkeep()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(calls.filter(c => c.url.pathname === '/web/KeepAlive.aspx')).toHaveLength(13)
  })

  it('re-logs in when keep-alive returns 403 and emits upkeepError on other failures', async () => {
    const routes = standardRoutes()
    let keepAliveStatus = 403
    routes.push({
      path: '/web/KeepAlive.aspx',
      reply: () => {
        const status = keepAliveStatus
        if (status === 403) {
          keepAliveStatus = 200
        }
        return { status, text: status === 200 ? 'OK' : '' }
      },
    })
    const { client, calls } = makeClient(routes)
    const errors = vi.fn()
    client.on('upkeepError', errors)
    await client.login()
    await client.keepAlive()
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(2)
    expect(errors).not.toHaveBeenCalled()
    keepAliveStatus = 500
    await client.keepAlive()
    expect(errors).toHaveBeenCalledTimes(1)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/api/client-session.test.ts`
Expected: FAIL, `ensureLoggedIn` is not a function.

- [ ] **Step 3: Add session code to src/api/client.ts**

Add `SessionExpiredError` to the errors import. Add these module-level constants after `IDENTITIES_PATH`:

```ts
export const KEEP_ALIVE_INTERVAL_MS = 60_000
```

Add these private fields to the class:

```ts
  private loginInFlight?: Promise<LoginResult>
  private keepAliveTimer?: NodeJS.Timeout
  private reloadTimer?: NodeJS.Timeout
```

Add these methods after `completeLoginAfterOtp()`:

```ts
  /** Log in if there is no usable session. Concurrent callers share one login. */
  async ensureLoggedIn(): Promise<void> {
    if (this.loggedIn) {
      return
    }
    await this.relogin()
  }

  private relogin(): Promise<LoginResult> {
    if (!this.loginInFlight) {
      this.loginInFlight = this.login().finally(() => {
        this.loginInFlight = undefined
      })
    }
    return this.loginInFlight
  }

  /**
   * Run an authenticated call. If Alarm.com says the session is gone (401/403),
   * sign in again exactly once and retry the call once.
   */
  async withSession<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureLoggedIn()
    try {
      return await fn()
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error
      }
      this.logger.warn('Alarm.com session expired; signing in again')
      this.loggedIn = false
      await this.relogin()
      this.emit('sessionRenewed')
      return await fn()
    }
  }

  startSessionUpkeep(): void {
    this.stopSessionUpkeep()
    const reloadEveryMs = this.identity?.inactivityWarningTimeoutMs ?? 780_000
    this.keepAliveTimer = setInterval(() => {
      void this.keepAlive()
    }, KEEP_ALIVE_INTERVAL_MS)
    this.reloadTimer = setInterval(() => {
      void this.reloadContext()
    }, reloadEveryMs)
    this.keepAliveTimer.unref()
    this.reloadTimer.unref()
  }

  stopSessionUpkeep(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
    }
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer)
    }
    this.keepAliveTimer = undefined
    this.reloadTimer = undefined
  }

  async keepAlive(): Promise<void> {
    if (!this.loggedIn || !this.identity) {
      return
    }
    const path = `${this.identity.keepAliveUrl}?timestamp=${Math.floor(Date.now() / 1000)}`
    try {
      await this.withSession(() => this.http.request(path, { accept: 'json' }))
    } catch (error) {
      this.logger.warn(`Alarm.com keep-alive failed: ${describeError(error)}`)
      this.emit('upkeepError', error)
    }
  }

  async reloadContext(): Promise<void> {
    if (!this.loggedIn || !this.identity) {
      return
    }
    const path = `${IDENTITIES_PATH}/${this.identity.identityId}/reloadContext`
    try {
      await this.withSession(() => this.http.request(path, {
        method: 'POST',
        json: { included: [], meta: { transformer_version: '1.1' } },
      }))
      this.emit('contextReloaded')
    } catch (error) {
      this.logger.warn(`Alarm.com session refresh failed: ${describeError(error)}`)
      this.emit('upkeepError', error)
    }
  }
```

Add this module-level helper at the bottom of the file and export it (the platform and CLI reuse it):

```ts
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/api && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/api/client.ts test/api/client-session.test.ts
git commit -m "feat(api): keep the session alive and re-login once on 401/403"
```

---

### Task 10: Device discovery

**Files:**
- Modify: `src/api/client.ts`
- Create: `test/api/client-discovery.test.ts`

**Interfaces:**
- Produces on `AlarmDotComClient`: `getSystem(): Promise<SystemInfo>`, `getSnapshot(): Promise<DeviceSnapshot>`, `getPartition(id: string): Promise<Partition>`, `getSensor(id: string, kind: SensorKind): Promise<Sensor>`. Constants `SYSTEMS_PATH = '/web/api/systems/systems'`, `DEVICES_PATH = '/web/api/devices'`, `BATCH_SIZE = 50`.

- [ ] **Step 1: Write the failing tests**

`test/api/client-discovery.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { PartitionState, SensorState } from '../../src/api/types.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

function makeClient(routes = standardRoutes()) {
  const fake = createFakeFetch(routes)
  const client = new AlarmDotComClient({ username: 'user@example.com', password: 'pw', fetch: fake.fetch })
  return { client, ...fake }
}

describe('discovery', () => {
  it('reads the system and fetches partitions, sensors, and water sensors', async () => {
    const { client, calls } = makeClient()
    const snap = await client.getSnapshot()
    expect(snap.system.name).toBe('Home')
    expect(snap.partitions).toHaveLength(1)
    expect(snap.partitions[0]).toMatchObject({ id: '103238342-1', state: PartitionState.Disarmed })
    expect(snap.sensors.map(s => s.id)).toEqual(['103238342-2', '103238342-3', '103238342-4', '103238342-5', '103238342-9'])
    expect(snap.sensors[4]).toMatchObject({ kind: 'water', state: SensorState.Dry })
    const sensorCall = calls.find(c => c.url.pathname === '/web/api/devices/sensors')!
    expect(sensorCall.url.searchParams.getAll('ids[]')).toEqual(['103238342-2', '103238342-3', '103238342-4', '103238342-5'])
  })

  it('logs in lazily when a discovery call happens first', async () => {
    const { client } = makeClient()
    expect(client.isLoggedIn).toBe(false)
    await client.getSystem()
    expect(client.isLoggedIn).toBe(true)
  })

  it('batches ids 50 per request and skips empty collections', async () => {
    const routes = standardRoutes()
    const ids = Array.from({ length: 60 }, (_, i) => `103238342-${100 + i}`)
    const system = fixture<{ data: { relationships: Record<string, { data: unknown[] }> } }>('system.json')
    system.data.relationships.sensors.data = ids.map(id => ({ id, type: 'devices/sensor' }))
    system.data.relationships.waterSensors.data = []
    routes[4] = { method: 'GET', path: '/web/api/systems/systems/13276704', reply: { json: system } }
    routes[6] = {
      method: 'GET',
      path: '/web/api/devices/sensors',
      reply: req => ({ json: { data: req.url.searchParams.getAll('ids[]').map(id => ({ id, type: 'devices/sensor', attributes: { description: id, deviceType: 1, state: 1 } })) } }),
    }
    const { client, calls } = makeClient(routes)
    const snap = await client.getSnapshot()
    expect(snap.sensors).toHaveLength(60)
    const sensorCalls = calls.filter(c => c.url.pathname === '/web/api/devices/sensors')
    expect(sensorCalls.map(c => c.url.searchParams.getAll('ids[]').length)).toEqual([50, 10])
    expect(calls.some(c => c.url.pathname === '/web/api/devices/waterSensors')).toBe(false)
  })

  it('skips a device class the account is not authorized for instead of failing', async () => {
    const routes = standardRoutes()
    routes[7] = { method: 'GET', path: '/web/api/devices/waterSensors', reply: { status: 423, json: { errors: [{ status: '423', code: 423 }] } } }
    const { client } = makeClient(routes)
    const snap = await client.getSnapshot()
    expect(snap.sensors.some(s => s.kind === 'water')).toBe(false)
    expect(snap.sensors).toHaveLength(4)
  })

  it('fetches a single partition and sensor by id', async () => {
    const routes = standardRoutes()
    routes.push(
      { path: '/web/api/devices/partitions/103238342-1', reply: { json: { data: fixture<{ data: unknown[] }>('partitions.json').data[0] } } },
      { path: '/web/api/devices/sensors/103238342-2', reply: { json: { data: fixture<{ data: unknown[] }>('sensors.json').data[0] } } },
    )
    const { client } = makeClient(routes)
    expect((await client.getPartition('103238342-1')).name).toBe('Home')
    expect((await client.getSensor('103238342-2', 'sensor')).name).toBe('Front Door')
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/api/client-discovery.test.ts`
Expected: FAIL, `getSnapshot` is not a function.

- [ ] **Step 3: Add discovery to src/api/client.ts**

Extend imports: add `NotAuthorizedError` to errors; add `parsePartition, parseSensor, parseSystem, resourcesOf` to parsers; add `DeviceSnapshot, JsonApiResource, Partition, Sensor, SensorKind, SystemInfo` to the type import. Add constants:

```ts
export const SYSTEMS_PATH = '/web/api/systems/systems'
export const DEVICES_PATH = '/web/api/devices'
export const BATCH_SIZE = 50
```

Add methods to the class:

```ts
  async getSystem(): Promise<SystemInfo> {
    const res = await this.withSession(() => this.http.request(`${SYSTEMS_PATH}/${this.requireIdentity().systemId}`))
    return parseSystem(res.body)
  }

  async getSnapshot(): Promise<DeviceSnapshot> {
    const system = await this.getSystem()
    const [partitionResources, sensorResources, waterResources] = await Promise.all([
      this.fetchCollection('partitions', system.partitionIds),
      this.fetchCollection('sensors', system.sensorIds),
      this.fetchCollection('waterSensors', system.waterSensorIds),
    ])
    return {
      system,
      partitions: partitionResources.map(parsePartition),
      sensors: [
        ...sensorResources.map(r => parseSensor(r, 'sensor')),
        ...waterResources.map(r => parseSensor(r, 'water')),
      ],
    }
  }

  async getPartition(id: string): Promise<Partition> {
    const res = await this.withSession(() => this.http.request(`${DEVICES_PATH}/partitions/${id}`))
    const [resource] = resourcesOf(res.body)
    return parsePartition(resource)
  }

  async getSensor(id: string, kind: SensorKind): Promise<Sensor> {
    const collection = kind === 'water' ? 'waterSensors' : 'sensors'
    const res = await this.withSession(() => this.http.request(`${DEVICES_PATH}/${collection}/${id}`))
    const [resource] = resourcesOf(res.body)
    return parseSensor(resource, kind)
  }

  private async fetchCollection(collection: string, ids: string[]): Promise<JsonApiResource[]> {
    const resources: JsonApiResource[] = []
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const chunk = ids.slice(i, i + BATCH_SIZE)
      const query = chunk.map(id => `ids[]=${encodeURIComponent(id)}`).join('&')
      try {
        const res = await this.withSession(() => this.http.request(`${DEVICES_PATH}/${collection}?${query}`))
        resources.push(...resourcesOf(res.body))
      } catch (error) {
        if (error instanceof NotAuthorizedError) {
          this.logger.warn(`Alarm.com denied access to ${collection} for this login; skipping that device type`)
          return []
        }
        throw error
      }
    }
    return resources
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/api && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/api/client.ts test/api/client-discovery.test.ts
git commit -m "feat(api): discover system, partitions, and sensors in batches"
```

---

### Task 11: Arming option validation and partition commands

**Files:**
- Create: `src/api/arming.ts`
- Modify: `src/api/client.ts`
- Create: `test/api/arming.test.ts`
- Create: `test/api/client-commands.test.ts`

**Interfaces:**
- Produces: `interface ArmBody { statePollOnly: false; forceBypass: boolean; noEntryDelay: boolean; silentArming: boolean; nightArming: boolean; selectiveBypass: false; forceArm: false }`, `buildArmBody(partition: Partition, mode: ArmMode, options: ArmOptions): { body: ArmBody; dropped: string[] }`, `DISARM_BODY: ArmBody`.
- On `AlarmDotComClient`: `arm(partition: Partition, mode: ArmMode, options?: ArmOptions): Promise<void>`, `disarm(partitionId: string): Promise<void>`.

- [ ] **Step 1: Write the failing arming tests**

`test/api/arming.test.ts`:

```ts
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
```

- [ ] **Step 2: Write the failing command tests**

`test/api/client-commands.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { ValidationError } from '../../src/api/errors.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { standardRoutes } from '../helpers/routes.js'

const P = '/web/api/devices/partitions/103238342-1'

async function loggedIn(extraRoutes: Parameters<typeof createFakeFetch>[0]) {
  const fake = createFakeFetch([...standardRoutes(), ...extraRoutes])
  const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
  const snap = await client.getSnapshot()
  return { client, partition: snap.partitions[0], ...fake }
}

describe('partition commands', () => {
  it('posts armStay with validated options', async () => {
    const { client, partition, calls } = await loggedIn([{ method: 'POST', path: `${P}/armStay`, reply: { json: { data: null } } }])
    await client.arm(partition, 'stay', { silentArming: true, noEntryDelay: true })
    const post = calls.find(c => c.url.pathname === `${P}/armStay`)!
    expect(JSON.parse(post.body)).toEqual({ statePollOnly: false, forceBypass: false, noEntryDelay: true, silentArming: true, nightArming: false, selectiveBypass: false, forceArm: false })
    expect(post.headers.get('accept')).toBe('application/vnd.api+json')
  })

  it('posts armAway for away and armStay with nightArming for night', async () => {
    const { client, partition, calls } = await loggedIn([
      { method: 'POST', path: `${P}/armAway`, reply: { json: { data: null } } },
      { method: 'POST', path: `${P}/armStay`, reply: { json: { data: null } } },
    ])
    await client.arm(partition, 'away')
    await client.arm(partition, 'night')
    expect(calls.some(c => c.url.pathname === `${P}/armAway`)).toBe(true)
    const night = calls.find(c => c.url.pathname === `${P}/armStay`)!
    expect(JSON.parse(night.body)).toMatchObject({ nightArming: true })
  })

  it('retries once without forceBypass on a 422', async () => {
    const bodies: string[] = []
    const { client, partition } = await loggedIn([{
      method: 'POST',
      path: `${P}/armAway`,
      reply: (req) => {
        bodies.push(req.body)
        return JSON.parse(req.body).forceBypass
          ? { status: 422, json: { errors: [{ code: 422, detail: 'Nothing to bypass' }] } }
          : { json: { data: null } }
      },
    }])
    await client.arm(partition, 'away', { forceBypass: true })
    expect(bodies.map(b => JSON.parse(b).forceBypass)).toEqual([true, false])
  })

  it('propagates a 422 that is unrelated to forceBypass', async () => {
    const { client, partition } = await loggedIn([{ method: 'POST', path: `${P}/armAway`, reply: { status: 422, json: { errors: [{ code: 422 }] } } }])
    await expect(client.arm(partition, 'away')).rejects.toBeInstanceOf(ValidationError)
  })

  it('posts disarm with the all-false body', async () => {
    const { client, calls } = await loggedIn([{ method: 'POST', path: `${P}/disarm`, reply: { json: { data: null } } }])
    await client.disarm('103238342-1')
    expect(JSON.parse(calls.find(c => c.url.pathname === `${P}/disarm`)!.body)).toMatchObject({ statePollOnly: false, forceBypass: false })
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/api/arming.test.ts test/api/client-commands.test.ts`
Expected: FAIL, modules or methods missing.

- [ ] **Step 4: Write src/api/arming.ts**

```ts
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
  const dropped: string[] = []

  const permit = (name: keyof ArmOptions, option: ArmingOption, always = false): boolean => {
    if (!options[name]) {
      return false
    }
    if (always || allowed.has(option)) {
      return true
    }
    dropped.push(name)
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
  return { body, dropped }
}
```

- [ ] **Step 5: Add commands to src/api/client.ts**

Import `buildArmBody, DISARM_BODY` from `./arming.js` and add `ArmMode, ArmOptions` to the type import. Add to the class:

```ts
  async arm(partition: Partition, mode: ArmMode, options: ArmOptions = {}): Promise<void> {
    const { body, dropped } = buildArmBody(partition, mode, options)
    if (dropped.length > 0) {
      this.logger.debug(`Partition "${partition.name}" does not support ${dropped.join(', ')} for ${mode}; arming without them`)
    }
    const action = mode === 'away' ? 'armAway' : 'armStay'
    const path = `${DEVICES_PATH}/partitions/${partition.id}/${action}`
    try {
      await this.withSession(() => this.http.request(path, { method: 'POST', json: body }))
    } catch (error) {
      if (error instanceof ValidationError && body.forceBypass) {
        this.logger.debug(`Alarm.com rejected forceBypass for "${partition.name}" (nothing to bypass); retrying without it`)
        await this.withSession(() => this.http.request(path, { method: 'POST', json: { ...body, forceBypass: false } }))
        return
      }
      throw error
    }
    this.logger.info(`Sent ${action}${mode === 'night' ? ' (night)' : ''} to "${partition.name}"`)
  }

  async disarm(partitionId: string): Promise<void> {
    await this.withSession(() => this.http.request(`${DEVICES_PATH}/partitions/${partitionId}/disarm`, { method: 'POST', json: DISARM_BODY }))
    this.logger.info(`Sent disarm to partition ${partitionId}`)
  }
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/api && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 7: Commit**

```bash
git add src/api/arming.ts src/api/client.ts test/api/arming.test.ts test/api/client-commands.test.ts
git commit -m "feat(api): arm and disarm partitions with validated options"
```

---

### Task 12: WebSocket event stream

**Files:**
- Create: `src/api/websocket.ts`
- Modify: `src/api/client.ts` (add `getWebSocketUrl()`)
- Create: `test/helpers/fake-socket.ts`
- Create: `test/api/websocket.test.ts`

**Interfaces:**
- Produces: `parseFrame(raw: string): DeviceEvent | undefined`, `interface EventStreamOptions { getUrl: () => Promise<string>; logger?: Logger; WebSocketImpl?: WebSocketConstructor; random?: () => number; maxFailuresBeforeFallback?: number }`, `class EventStream extends EventEmitter { start(): void; stop(): void; reconnect(): void; readonly connected: boolean }` with events `'event' (DeviceEvent)`, `'connected'`, `'reconnected'`, `'disconnected' (code: number)`, `'fallback'`, `'authError' (error)`.
- On `AlarmDotComClient`: `getWebSocketUrl(): Promise<string>`, `WEBSOCKET_TOKEN_PATH = '/web/api/websockets/token'`.

- [ ] **Step 1: Write test/helpers/fake-socket.ts**

```ts
type Listener = (event: any) => void

export class FakeSocket {
  static instances: FakeSocket[] = []
  static reset(): void {
    FakeSocket.instances = []
  }

  readyState = 0
  closed = false
  private listeners = new Map<string, Listener[]>()

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.readyState = 3
    this.dispatch('close', { code: 1000 })
  }

  serverOpen(): void {
    this.readyState = 1
    this.dispatch('open', {})
  }

  serverMessage(payload: unknown): void {
    this.dispatch('message', { data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
  }

  serverClose(code: number): void {
    this.closed = true
    this.readyState = 3
    this.dispatch('close', { code })
  }

  serverError(): void {
    this.dispatch('error', {})
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }
}
```

- [ ] **Step 2: Write the failing tests**

`test/api/websocket.test.ts`:

```ts
import type { DeviceEvent } from '../../src/api/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AlarmDotComClient } from '../../src/api/client.js'
import { SessionExpiredError } from '../../src/api/errors.js'
import { PartitionState, SensorState } from '../../src/api/types.js'
import { EventStream, parseFrame } from '../../src/api/websocket.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { standardRoutes } from '../helpers/routes.js'

describe('parseFrame', () => {
  const base = { EventDateUtc: '2026-08-31T20:00:00Z', UnitId: 103238342, DeviceId: 1, EventValue: 0, CorrelatedId: null, QstringForExtraData: '', DeviceType: 1 }

  it('maps partition arming events', () => {
    expect(parseFrame(JSON.stringify({ ...base, EventType: 9 }))).toEqual({ deviceId: '103238342-1', eventType: 9, partitionState: PartitionState.ArmedStay })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 113 }))).toMatchObject({ partitionState: PartitionState.ArmedNight })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 8 }))).toMatchObject({ partitionState: PartitionState.Disarmed })
  })

  it('maps alarm, sensor, bypass and tamper events', () => {
    expect(parseFrame(JSON.stringify({ ...base, EventType: 1 }))).toMatchObject({ alarm: 'triggered' })
    expect(parseFrame(JSON.stringify({ ...base, EventType: 238 }))).toMatchObject({ alarm: 'cancelled' })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 15 }))).toEqual({ deviceId: '103238342-2', eventType: 15, sensorState: SensorState.Open })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 0 }))).toMatchObject({ sensorState: SensorState.Closed })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 13 }))).toMatchObject({ bypassed: true })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 35 }))).toMatchObject({ bypassed: false })
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 7 }))).toMatchObject({ tampered: true })
  })

  it('returns a bare event for unknown types and ignores non-event frames', () => {
    expect(parseFrame(JSON.stringify({ ...base, DeviceId: 2, EventType: 999 }))).toEqual({ deviceId: '103238342-2', eventType: 999 })
    expect(parseFrame(JSON.stringify({ ChangeDateUtc: 'x', UnitId: 1, DeviceId: 2, Property: 1, PropertyValue: 7000 }))).toBeUndefined()
    expect(parseFrame(JSON.stringify({ EventDateUtc: 'x', UnitId: 1, DeviceId: 2, NewState: 1, FlagMask: 1 }))).toBeUndefined()
    expect(parseFrame('not json')).toBeUndefined()
  })
})

describe('AlarmDotComClient.getWebSocketUrl', () => {
  it('fetches a token and builds the endpoint URL', async () => {
    const routes = standardRoutes()
    routes.push({ path: '/web/api/websockets/token', reply: { json: { value: 'TOKEN', metaData: { endpoint: 'wss://webskt.alarm.com:8443' }, errors: [] }, headers: { 'content-type': 'application/json' } } })
    const fake = createFakeFetch(routes)
    const client = new AlarmDotComClient({ username: 'u', password: 'p', fetch: fake.fetch })
    await expect(client.getWebSocketUrl()).resolves.toBe('wss://webskt.alarm.com:8443/?auth=TOKEN')
    expect(fake.calls.at(-1)!.headers.get('accept')).toBe('application/json')
  })
})

describe('EventStream', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.reset()
  })
  afterEach(() => vi.useRealTimers())

  function stream(getUrl = vi.fn(async () => 'wss://x/?auth=t'), extra: Partial<ConstructorParameters<typeof EventStream>[0]> = {}) {
    const s = new EventStream({ getUrl, WebSocketImpl: FakeSocket as any, random: () => 0.5, ...extra })
    const events: DeviceEvent[] = []
    const emitted: string[] = []
    s.on('event', e => events.push(e))
    for (const name of ['connected', 'reconnected', 'disconnected', 'fallback', 'authError']) {
      s.on(name, () => emitted.push(name))
    }
    return { s, events, emitted, getUrl }
  }

  async function flush() {
    await vi.advanceTimersByTimeAsync(0)
  }

  it('connects with a fresh token and emits parsed events', async () => {
    const { s, events, emitted } = stream()
    s.start()
    await flush()
    expect(FakeSocket.instances).toHaveLength(1)
    FakeSocket.instances[0].serverOpen()
    expect(emitted).toEqual(['connected'])
    expect(s.connected).toBe(true)
    FakeSocket.instances[0].serverMessage({ EventDateUtc: 'x', UnitId: 1, DeviceId: 2, EventType: 15, EventValue: 0 })
    expect(events).toEqual([{ deviceId: '1-2', eventType: 15, sensorState: SensorState.Open }])
    s.stop()
  })

  it('reconnects with backoff, fetches a new token each time, and emits reconnected', async () => {
    const { s, emitted, getUrl } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1008)
    expect(emitted).toEqual(['connected', 'disconnected'])
    expect(s.connected).toBe(false)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(FakeSocket.instances).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(getUrl).toHaveBeenCalledTimes(2)
    FakeSocket.instances[1].serverOpen()
    expect(emitted).toEqual(['connected', 'disconnected', 'connected', 'reconnected'])
    s.stop()
  })

  it('doubles the delay per failed attempt, caps at 5 minutes, and emits fallback after 5 failures', async () => {
    const { s, emitted } = stream()
    s.start()
    await flush()
    const delays: number[] = []
    let last = Date.now()
    for (let i = 0; i < 7; i++) {
      FakeSocket.instances.at(-1)!.serverClose(1006)
      const before = FakeSocket.instances.length
      while (FakeSocket.instances.length === before) {
        await vi.advanceTimersByTimeAsync(1_000)
      }
      delays.push(Date.now() - last)
      last = Date.now()
    }
    expect(delays[0]).toBeGreaterThanOrEqual(5_000)
    expect(delays[1]).toBeGreaterThanOrEqual(10_000)
    expect(delays[2]).toBeGreaterThanOrEqual(20_000)
    expect(Math.max(...delays)).toBeLessThanOrEqual(301_000)
    expect(emitted.filter(e => e === 'fallback')).toHaveLength(1)
    FakeSocket.instances.at(-1)!.serverOpen()
    expect(emitted.at(-1)).toBe('connected')
    s.stop()
  })

  it('emits authError when the token fetch says the session expired, then keeps retrying', async () => {
    const getUrl = vi.fn(async () => {
      throw new SessionExpiredError('gone')
    })
    const { s, emitted } = stream(getUrl)
    s.start()
    await flush()
    expect(emitted).toEqual(['authError'])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(getUrl).toHaveBeenCalledTimes(2)
    s.stop()
  })

  it('reconnect() closes the current socket and reconnects immediately', async () => {
    const { s, getUrl } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    s.reconnect()
    await flush()
    expect(FakeSocket.instances[0].closed).toBe(true)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(getUrl).toHaveBeenCalledTimes(2)
    s.stop()
  })

  it('stop() closes the socket and suppresses reconnects', async () => {
    const { s } = stream()
    s.start()
    await flush()
    FakeSocket.instances[0].serverOpen()
    s.stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(FakeSocket.instances[0].closed).toBe(true)
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/api/websocket.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 4: Add getWebSocketUrl to src/api/client.ts**

Add the constant and method:

```ts
export const WEBSOCKET_TOKEN_PATH = '/web/api/websockets/token'
```

```ts
  /** Fetch a one-shot websocket token and build the connection URL. */
  async getWebSocketUrl(): Promise<string> {
    const res = await this.withSession(() => this.http.request(WEBSOCKET_TOKEN_PATH, { accept: 'json' }))
    const body = res.body as { value?: string, metaData?: { endpoint?: string } } | null
    const token = body?.value
    const endpoint = body?.metaData?.endpoint
    if (!token || !endpoint) {
      throw new UnexpectedResponseError('Alarm.com websocket token response was missing the token or endpoint', { url: res.url })
    }
    const url = new URL(endpoint)
    url.pathname = '/'
    url.searchParams.set('auth', token)
    return url.toString()
  }
```

- [ ] **Step 5: Write src/api/websocket.ts**

```ts
import type { DeviceEvent, Logger } from './types.js'
import { EventEmitter } from 'node:events'
import { SessionExpiredError } from './errors.js'
import { PartitionState, SensorState, silentLogger } from './types.js'

export interface WebSocketLike {
  readyState: number
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void) => void
  close: () => void
}

export type WebSocketConstructor = new (url: string) => WebSocketLike

export interface EventStreamOptions {
  getUrl: () => Promise<string>
  logger?: Logger
  WebSocketImpl?: WebSocketConstructor
  random?: () => number
  maxFailuresBeforeFallback?: number
}

const PARTITION_EVENTS: Record<number, PartitionState> = {
  8: PartitionState.Disarmed,
  9: PartitionState.ArmedStay,
  10: PartitionState.ArmedAway,
  113: PartitionState.ArmedNight,
}

const ALARM_EVENTS: Record<number, DeviceEvent['alarm']> = {
  1: 'triggered',
  62: 'pending',
  238: 'cancelled',
}

const SENSOR_EVENTS: Record<number, SensorState> = {
  0: SensorState.Closed,
  15: SensorState.Open,
}

const BYPASS_EVENTS: Record<number, boolean> = { 13: true, 35: false }
const TAMPER_EVENT = 7

export const MIN_RECONNECT_MS = 5_000
export const MAX_RECONNECT_MS = 300_000

/** Turn a raw websocket frame into a DeviceEvent, or undefined for frames we ignore. */
export function parseFrame(raw: string): DeviceEvent | undefined {
  let frame: Record<string, unknown>
  try {
    frame = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!frame || typeof frame !== 'object' || typeof frame.EventType !== 'number') {
    return undefined
  }
  if (frame.UnitId === undefined || frame.DeviceId === undefined) {
    return undefined
  }
  const eventType = frame.EventType
  const event: DeviceEvent = { deviceId: `${frame.UnitId}-${frame.DeviceId}`, eventType }
  if (eventType in PARTITION_EVENTS) {
    event.partitionState = PARTITION_EVENTS[eventType]
  } else if (eventType in ALARM_EVENTS) {
    event.alarm = ALARM_EVENTS[eventType]
  } else if (eventType in SENSOR_EVENTS) {
    event.sensorState = SENSOR_EVENTS[eventType]
  } else if (eventType in BYPASS_EVENTS) {
    event.bypassed = BYPASS_EVENTS[eventType]
  } else if (eventType === TAMPER_EVENT) {
    event.tampered = true
  }
  return event
}

export class EventStream extends EventEmitter {
  private readonly options: EventStreamOptions
  private readonly logger: Logger
  private readonly random: () => number
  private readonly maxFailures: number
  private socket?: WebSocketLike
  private timer?: NodeJS.Timeout
  private stopped = true
  private opened = false
  private everConnected = false
  private failures = 0
  private fallbackAnnounced = false
  private reconnectImmediately = false

  constructor(options: EventStreamOptions) {
    super()
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.random = options.random ?? Math.random
    this.maxFailures = options.maxFailuresBeforeFallback ?? 5
  }

  get connected(): boolean {
    return this.opened
  }

  start(): void {
    if (!this.stopped) {
      return
    }
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.socket?.close()
    this.socket = undefined
    this.opened = false
  }

  /** Drop the current socket and reconnect right away with a fresh token. */
  reconnect(): void {
    if (this.stopped) {
      return
    }
    this.clearTimer()
    if (this.socket) {
      this.reconnectImmediately = true
      this.socket.close()
    } else {
      void this.connect()
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return
    }
    let url: string
    try {
      url = await this.options.getUrl()
    } catch (error) {
      this.failures++
      if (error instanceof SessionExpiredError) {
        this.emit('authError', error)
      } else {
        this.logger.warn(`Alarm.com websocket token request failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.scheduleReconnect()
      return
    }
    if (this.stopped) {
      return
    }
    const Impl = this.options.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketConstructor)
    const socket = new Impl(url)
    this.socket = socket
    this.opened = false

    socket.addEventListener('open', () => {
      this.opened = true
      this.failures = 0
      this.fallbackAnnounced = false
      const isReconnect = this.everConnected
      this.everConnected = true
      this.logger.info(isReconnect ? 'Alarm.com live updates reconnected' : 'Alarm.com live updates connected')
      this.emit('connected')
      if (isReconnect) {
        this.emit('reconnected')
      }
    })
    socket.addEventListener('message', (event: { data: unknown }) => {
      const parsed = parseFrame(String(event.data))
      if (parsed) {
        this.emit('event', parsed)
      }
    })
    socket.addEventListener('error', () => {
      this.logger.debug('Alarm.com websocket error')
    })
    socket.addEventListener('close', (event: { code?: number }) => {
      if (this.socket !== socket) {
        return
      }
      this.socket = undefined
      const wasOpen = this.opened
      this.opened = false
      if (this.stopped) {
        return
      }
      if (!wasOpen) {
        this.failures++
      }
      const code = event.code ?? 0
      if (code === 1008) {
        this.logger.debug('Alarm.com websocket rejected the token; a new one will be requested')
      }
      this.emit('disconnected', code)
      if (this.reconnectImmediately) {
        this.reconnectImmediately = false
        void this.connect()
        return
      }
      this.scheduleReconnect()
    })
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return
    }
    if (this.failures >= this.maxFailures && !this.fallbackAnnounced) {
      this.fallbackAnnounced = true
      this.logger.warn(`Alarm.com live updates failed ${this.failures} times in a row; falling back to polling until the connection recovers`)
      this.emit('fallback')
    }
    const exponent = Math.min(Math.max(this.failures - 1, 0), 6)
    const base = Math.min(MIN_RECONNECT_MS * 2 ** exponent, MAX_RECONNECT_MS)
    const delay = Math.round(base * (0.75 + this.random() * 0.5))
    this.clearTimer()
    this.timer = setTimeout(() => {
      void this.connect()
    }, delay)
    this.timer.unref()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}
```

Note on the backoff: a close after a successful open leaves `failures` at 0, so the first reconnect waits the minimum 5 s; every unsuccessful attempt after that doubles.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/api && npm run lint`
Expected: PASS, lint clean. If the backoff test is flaky on the exact `delays` values, loosen only the lower bounds; the sequence 5 s, 10 s, 20 s, 40 s, 80 s, 160 s, 300 s (cap) at `random = 0.5` is the intended behaviour.

- [ ] **Step 7: Add the API barrel export**

`src/api/index.ts`:

```ts
export { buildArmBody, DISARM_BODY } from './arming.js'
export type { ArmBody } from './arming.js'
export { AUTH_DIR_NAME, AUTH_FILE_NAME, AuthStore } from './auth-store.js'
export type { StoredAuth } from './auth-store.js'
export { AlarmDotComClient, describeError, KEEP_ALIVE_INTERVAL_MS } from './client.js'
export type { ClientOptions } from './client.js'
export * from './errors.js'
export { HttpSession, TWO_FACTOR_COOKIE } from './http.js'
export type { FetchLike, HttpResponse, RequestOptions } from './http.js'
export * from './types.js'
export { EventStream, parseFrame } from './websocket.js'
export type { EventStreamOptions } from './websocket.js'
```

Run `npm run lint` and fix any `perfectionist/sort-exports` ordering the linter asks for.

- [ ] **Step 8: Commit**

```bash
git add src/api/websocket.ts src/api/client.ts src/api/index.ts test/helpers/fake-socket.ts test/api/websocket.test.ts
git commit -m "feat(api): add websocket event stream with backoff and polling fallback"
```

---

### Task 13: Plugin config parsing

**Files:**
- Create: `src/platform/config.ts`
- Create: `test/platform/config.test.ts`

**Interfaces:**
- Produces: `interface ArmingModeConfig { noEntryDelay: boolean; silentArming: boolean; forceBypass: boolean }`, `interface PluginConfig { name: string; username: string; password: string; twoFactorToken?: string; armingModes: Record<ArmMode, ArmingModeConfig>; ignoredDevices: string[]; pollIntervalSeconds: number; reconcileIntervalMinutes: number; logLevel: 'info' | 'debug' }`, `parseConfig(raw: Record<string, unknown>): PluginConfig` (throws `Error` naming missing fields), `DEFAULT_ARMING_MODES`.

- [ ] **Step 1: Write the failing test**

`test/platform/config.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/platform/config.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/platform/config.ts**

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/platform/config.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/platform/config.ts test/platform/config.test.ts
git commit -m "feat(platform): parse plugin config with silent-arming defaults"
```

---

### Task 14: HomeKit mapping functions

**Files:**
- Create: `src/platform/mapping.ts`
- Create: `test/platform/mapping.test.ts`

**Interfaces:**
- Produces: `HAP_SECURITY = { STAY_ARM: 0, AWAY_ARM: 1, NIGHT_ARM: 2, DISARMED: 3, ALARM_TRIGGERED: 4 }`, `type SensorServiceKind = 'contact' | 'motion' | 'smoke' | 'co' | 'leak'`, `partitionCurrentState(p: Pick<Partition, 'state' | 'hasActiveAlarm'>): number | undefined`, `partitionTargetState(state: PartitionState): number | undefined`, `validTargetStates(p: Pick<Partition, 'supportsNightArming'>): number[]`, `targetToArmMode(target: number): ArmMode | 'disarm' | undefined`, `sensorServiceKind(s: Pick<Sensor, 'kind' | 'deviceType' | 'state'>): SensorServiceKind | undefined`, `contactSensorState(state: SensorState): 0 | 1`, `motionDetected(state: SensorState): boolean`, `smokeDetected(state: SensorState): 0 | 1`, `carbonMonoxideDetected(state: SensorState): 0 | 1`, `leakDetected(state: SensorState): 0 | 1`, `SKIPPED_DEVICE_TYPES`.

- [ ] **Step 1: Write the failing tests**

`test/platform/mapping.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { PartitionState, SensorDeviceType, SensorState } from '../../src/api/types.js'
import {
  carbonMonoxideDetected,
  contactSensorState,
  HAP_SECURITY,
  leakDetected,
  motionDetected,
  partitionCurrentState,
  partitionTargetState,
  sensorServiceKind,
  smokeDetected,
  targetToArmMode,
  validTargetStates,
} from '../../src/platform/mapping.js'

describe('partition mapping', () => {
  it.each([
    [PartitionState.Disarmed, false, HAP_SECURITY.DISARMED],
    [PartitionState.ArmedStay, false, HAP_SECURITY.STAY_ARM],
    [PartitionState.ArmedAway, false, HAP_SECURITY.AWAY_ARM],
    [PartitionState.ArmedNight, false, HAP_SECURITY.NIGHT_ARM],
    [PartitionState.ArmedAway, true, HAP_SECURITY.ALARM_TRIGGERED],
    [PartitionState.Disarmed, true, HAP_SECURITY.ALARM_TRIGGERED],
    [PartitionState.Unknown, false, undefined],
    [PartitionState.Hidden, false, undefined],
  ])('current state %s alarm=%s -> %s', (state, hasActiveAlarm, expected) => {
    expect(partitionCurrentState({ state, hasActiveAlarm })).toBe(expected)
  })

  it('maps target state without an alarm value', () => {
    expect(partitionTargetState(PartitionState.ArmedNight)).toBe(HAP_SECURITY.NIGHT_ARM)
    expect(partitionTargetState(PartitionState.Unknown)).toBeUndefined()
  })

  it('offers night only when supported', () => {
    expect(validTargetStates({ supportsNightArming: true })).toEqual([0, 1, 2, 3])
    expect(validTargetStates({ supportsNightArming: false })).toEqual([0, 1, 3])
  })

  it('maps HomeKit targets to arm modes', () => {
    expect(targetToArmMode(HAP_SECURITY.STAY_ARM)).toBe('stay')
    expect(targetToArmMode(HAP_SECURITY.AWAY_ARM)).toBe('away')
    expect(targetToArmMode(HAP_SECURITY.NIGHT_ARM)).toBe('night')
    expect(targetToArmMode(HAP_SECURITY.DISARMED)).toBe('disarm')
    expect(targetToArmMode(HAP_SECURITY.ALARM_TRIGGERED)).toBeUndefined()
  })
})

describe('sensorServiceKind', () => {
  it.each([
    [SensorDeviceType.Contact, SensorState.Closed, 'contact'],
    [SensorDeviceType.ContactShock, SensorState.Closed, 'contact'],
    [SensorDeviceType.Motion, SensorState.Idle, 'motion'],
    [SensorDeviceType.PanelMotion, SensorState.Idle, 'motion'],
    [SensorDeviceType.Smoke, SensorState.Closed, 'smoke'],
    [SensorDeviceType.CarbonMonoxide, SensorState.Closed, 'co'],
    [SensorDeviceType.GlassBreak, SensorState.Closed, 'contact'],
    [SensorDeviceType.PanelGlassBreak, SensorState.Closed, 'contact'],
    [SensorDeviceType.PanicButton, SensorState.Unknown, undefined],
    [SensorDeviceType.FixedPanic, SensorState.Unknown, undefined],
    [SensorDeviceType.Siren, SensorState.Unknown, undefined],
    [SensorDeviceType.PanelImageSensor, SensorState.Unknown, undefined],
    [SensorDeviceType.MobilePhone, SensorState.Unknown, undefined],
    [SensorDeviceType.HeatOrFreeze, SensorState.Closed, 'contact'],
    [SensorDeviceType.HeatOrFreeze, SensorState.Idle, 'motion'],
    [777, SensorState.Open, 'contact'],
    [777, SensorState.Active, 'motion'],
    [777, SensorState.Wet, 'leak'],
    [777, SensorState.Unknown, undefined],
    [null, SensorState.Closed, 'contact'],
  ])('deviceType %s state %s -> %s', (deviceType, state, expected) => {
    expect(sensorServiceKind({ kind: 'sensor', deviceType, state })).toBe(expected)
  })

  it('always maps water sensors to leak', () => {
    expect(sensorServiceKind({ kind: 'water', deviceType: null, state: SensorState.Unknown })).toBe('leak')
  })
})

describe('sensor characteristic values', () => {
  it('maps states to HAP values', () => {
    expect(contactSensorState(SensorState.Open)).toBe(1)
    expect(contactSensorState(SensorState.Closed)).toBe(0)
    expect(contactSensorState(SensorState.Unknown)).toBe(0)
    expect(motionDetected(SensorState.Active)).toBe(true)
    expect(motionDetected(SensorState.Idle)).toBe(false)
    expect(smokeDetected(SensorState.Open)).toBe(1)
    expect(smokeDetected(SensorState.Closed)).toBe(0)
    expect(carbonMonoxideDetected(SensorState.Open)).toBe(1)
    expect(leakDetected(SensorState.Wet)).toBe(1)
    expect(leakDetected(SensorState.Dry)).toBe(0)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/platform/mapping.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/platform/mapping.ts**

```ts
import type { ArmMode, Partition, Sensor } from '../api/types.js'
import { PartitionState, SensorDeviceType, SensorState } from '../api/types.js'

/** HAP SecuritySystemCurrentState / TargetState values (fixed by the HAP spec). */
export const HAP_SECURITY = {
  STAY_ARM: 0,
  AWAY_ARM: 1,
  NIGHT_ARM: 2,
  DISARMED: 3,
  ALARM_TRIGGERED: 4,
} as const

export type SensorServiceKind = 'contact' | 'motion' | 'smoke' | 'co' | 'leak'

export const SKIPPED_DEVICE_TYPES: ReadonlySet<number> = new Set([
  SensorDeviceType.PanicButton,
  SensorDeviceType.FixedPanic,
  SensorDeviceType.Siren,
  SensorDeviceType.PanelImageSensor,
  SensorDeviceType.MobilePhone,
])

const STATE_TO_TARGET: Partial<Record<PartitionState, number>> = {
  [PartitionState.Disarmed]: HAP_SECURITY.DISARMED,
  [PartitionState.ArmedStay]: HAP_SECURITY.STAY_ARM,
  [PartitionState.ArmedAway]: HAP_SECURITY.AWAY_ARM,
  [PartitionState.ArmedNight]: HAP_SECURITY.NIGHT_ARM,
}

export function partitionTargetState(state: PartitionState): number | undefined {
  return STATE_TO_TARGET[state]
}

export function partitionCurrentState(p: Pick<Partition, 'state' | 'hasActiveAlarm'>): number | undefined {
  if (p.hasActiveAlarm) {
    return HAP_SECURITY.ALARM_TRIGGERED
  }
  return partitionTargetState(p.state)
}

export function validTargetStates(p: Pick<Partition, 'supportsNightArming'>): number[] {
  const values = [HAP_SECURITY.STAY_ARM, HAP_SECURITY.AWAY_ARM]
  if (p.supportsNightArming) {
    values.push(HAP_SECURITY.NIGHT_ARM)
  }
  values.push(HAP_SECURITY.DISARMED)
  return values
}

export function targetToArmMode(target: number): ArmMode | 'disarm' | undefined {
  switch (target) {
    case HAP_SECURITY.STAY_ARM: return 'stay'
    case HAP_SECURITY.AWAY_ARM: return 'away'
    case HAP_SECURITY.NIGHT_ARM: return 'night'
    case HAP_SECURITY.DISARMED: return 'disarm'
    default: return undefined
  }
}

const TYPE_TO_KIND: Partial<Record<number, SensorServiceKind>> = {
  [SensorDeviceType.Contact]: 'contact',
  [SensorDeviceType.ContactShock]: 'contact',
  [SensorDeviceType.GlassBreak]: 'contact',
  [SensorDeviceType.PanelGlassBreak]: 'contact',
  [SensorDeviceType.Motion]: 'motion',
  [SensorDeviceType.PanelMotion]: 'motion',
  [SensorDeviceType.Smoke]: 'smoke',
  [SensorDeviceType.CarbonMonoxide]: 'co',
}

function kindFromState(state: SensorState): SensorServiceKind | undefined {
  switch (state) {
    case SensorState.Closed:
    case SensorState.Open:
      return 'contact'
    case SensorState.Idle:
    case SensorState.Active:
      return 'motion'
    case SensorState.Dry:
    case SensorState.Wet:
      return 'leak'
    default:
      return undefined
  }
}

export function sensorServiceKind(s: Pick<Sensor, 'kind' | 'deviceType' | 'state'>): SensorServiceKind | undefined {
  if (s.kind === 'water') {
    return 'leak'
  }
  if (s.deviceType !== null && SKIPPED_DEVICE_TYPES.has(s.deviceType)) {
    return undefined
  }
  if (s.deviceType !== null && TYPE_TO_KIND[s.deviceType]) {
    return TYPE_TO_KIND[s.deviceType]
  }
  return kindFromState(s.state)
}

export function contactSensorState(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function motionDetected(state: SensorState): boolean {
  return state === SensorState.Active
}

export function smokeDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function carbonMonoxideDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Open ? 1 : 0
}

export function leakDetected(state: SensorState): 0 | 1 {
  return state === SensorState.Wet ? 1 : 0
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/platform/mapping.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/platform/mapping.ts test/platform/mapping.test.ts
git commit -m "feat(platform): add pure Alarm.com to HomeKit mapping functions"
```

---

### Task 15: Partition accessory (SecuritySystem)

**Files:**
- Create: `src/platform/accessory-types.ts`
- Create: `src/platform/partition.ts`
- Create: `test/helpers/hap.ts`
- Create: `test/platform/partition.test.ts`

**Interfaces:**
- Produces (`accessory-types.ts`): `interface AccessoryLike { displayName: string; UUID: string; context: Record<string, unknown>; getService: (service: WithUUID<typeof Service>) => Service | undefined; addService: (service: WithUUID<typeof Service>, name?: string) => Service; removeService: (service: Service) => void }`, `interface AccessoryContext { hap: HAP; log: Logger }`.
- Produces (`partition.ts`): `interface PartitionDeps extends AccessoryContext { client: Pick<AlarmDotComClient, 'arm' | 'disarm'>; armingModes: Record<ArmMode, ArmingModeConfig> }`, `class PartitionAccessory { constructor(deps: PartitionDeps, accessory: AccessoryLike, partition: Partition); readonly id: string; readonly kind: 'partition'; update(partition: Partition): void; applyEvent(event: DeviceEvent): void; setFault(on: boolean): void; setTargetState(value: number): Promise<void>; get partition(): Partition }`, `PENDING_TARGET_TTL_MS = 60_000`.
- Test helper: `makeAccessory(name: string, id: string): AccessoryLike` backed by `@homebridge/hap-nodejs`.

- [ ] **Step 1: Write test/helpers/hap.ts**

```ts
import type { AccessoryLike } from '../../src/platform/accessory-types.js'
import * as hap from '@homebridge/hap-nodejs'

export { hap }

export function makeAccessory(name: string, id: string): AccessoryLike & { raw: hap.Accessory } {
  const raw = new hap.Accessory(name, hap.uuid.generate(`alarm-dot-com:${id}`))
  return {
    raw,
    displayName: name,
    UUID: raw.UUID,
    context: {},
    getService: s => raw.getService(s),
    addService: (s, n) => raw.addService(s, n ?? name),
    removeService: s => raw.removeService(s),
  }
}

export function value(service: hap.Service, characteristic: hap.WithUUID<new () => hap.Characteristic>): unknown {
  return service.getCharacteristic(characteristic).value
}
```

- [ ] **Step 2: Write the failing tests**

`test/platform/partition.test.ts`:

```ts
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
  const client = { arm: vi.fn(async () => {}), disarm: vi.fn(async () => {}) }
  const accessory = makeAccessory('Home', '1-1')
  const handler = new PartitionAccessory({ hap, log: silentLogger, client, armingModes: DEFAULT_ARMING_MODES }, accessory, partition(overrides))
  const service = accessory.getService(hap.Service.SecuritySystem)!
  return { client, accessory, handler, service }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('PartitionAccessory', () => {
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
    vi.advanceTimersByTime(61_000)
    handler.update(partition({ state: PartitionState.Disarmed }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
  })

  it('disarms and maps night to the night mode', async () => {
    const { client, handler } = build()
    await handler.setTargetState(HAP_SECURITY.DISARMED)
    expect(client.disarm).toHaveBeenCalledWith('1-1')
    await handler.setTargetState(HAP_SECURITY.NIGHT_ARM)
    expect(client.arm).toHaveBeenLastCalledWith(expect.anything(), 'night', DEFAULT_ARMING_MODES.night)
  })

  it('throws a HapStatusError and drops the optimistic target when the command fails', async () => {
    const { client, handler, service } = build()
    client.arm.mockRejectedValueOnce(new Error('boom'))
    await expect(handler.setTargetState(HAP_SECURITY.AWAY_ARM)).rejects.toBeInstanceOf(hap.HapStatusError)
    handler.update(partition({ state: PartitionState.Disarmed }))
    expect(value(service, hap.Characteristic.SecuritySystemTargetState)).toBe(HAP_SECURITY.DISARMED)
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
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/platform/partition.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 4: Write src/platform/accessory-types.ts**

```ts
import type { HAP, Service, WithUUID } from 'homebridge'
import type { Logger } from '../api/types.js'

/** The subset of Homebridge's PlatformAccessory the handlers use, so tests can supply a hap-nodejs Accessory. */
export interface AccessoryLike {
  displayName: string
  UUID: string
  context: Record<string, unknown>
  getService: (service: WithUUID<typeof Service>) => Service | undefined
  addService: (service: WithUUID<typeof Service>, name?: string) => Service
  removeService: (service: Service) => void
}

export interface AccessoryContext {
  hap: HAP
  log: Logger
}

export interface StoredAccessoryContext {
  id: string
  kind: string
  name: string
}
```

- [ ] **Step 5: Write src/platform/partition.ts**

```ts
import type { Service } from 'homebridge'
import type { AlarmDotComClient } from '../api/client.js'
import type { ArmMode, DeviceEvent, Partition } from '../api/types.js'
import type { AccessoryContext, AccessoryLike } from './accessory-types.js'
import type { ArmingModeConfig } from './config.js'
import { describeError } from '../api/client.js'
import { PLUGIN_VERSION } from '../settings.js'
import { HAP_SECURITY, partitionCurrentState, partitionTargetState, targetToArmMode, validTargetStates } from './mapping.js'

export interface PartitionDeps extends AccessoryContext {
  client: Pick<AlarmDotComClient, 'arm' | 'disarm'>
  armingModes: Record<ArmMode, ArmingModeConfig>
}

export const PENDING_TARGET_TTL_MS = 60_000

export class PartitionAccessory {
  readonly kind = 'partition' as const
  readonly id: string
  private readonly service: Service
  private current: Partition
  private pendingTarget?: { value: number, since: number }
  private lastKnownCurrent?: number

  constructor(private readonly deps: PartitionDeps, private readonly accessory: AccessoryLike, partition: Partition) {
    this.id = partition.id
    this.current = partition
    const { Service, Characteristic } = deps.hap

    accessory.context.id = partition.id
    accessory.context.kind = this.kind
    accessory.context.name = partition.name

    const info = accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation)
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Alarm.com')
      .setCharacteristic(Characteristic.Model, 'Security Panel')
      .setCharacteristic(Characteristic.SerialNumber, partition.id)
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION)

    this.service = accessory.getService(Service.SecuritySystem) ?? accessory.addService(Service.SecuritySystem, partition.name)
    this.service.setCharacteristic(Characteristic.Name, partition.name)
    this.service.getCharacteristic(Characteristic.SecuritySystemTargetState)
      .setProps({ validValues: validTargetStates(partition) })
      .onSet(value => this.setTargetState(Number(value)))

    this.update(partition)
  }

  get partition(): Partition {
    return this.current
  }

  update(partition: Partition): void {
    const { Characteristic } = this.deps.hap
    this.current = partition
    this.service.getCharacteristic(Characteristic.SecuritySystemTargetState).setProps({ validValues: validTargetStates(partition) })

    const current = partitionCurrentState(partition)
    if (current !== undefined) {
      this.lastKnownCurrent = current
      this.service.updateCharacteristic(Characteristic.SecuritySystemCurrentState, current)
    }
    const confirmed = partitionTargetState(partition.state)
    if (this.pendingTarget) {
      const expired = Date.now() - this.pendingTarget.since > PENDING_TARGET_TTL_MS
      if (confirmed === this.pendingTarget.value || expired) {
        this.pendingTarget = undefined
      }
    }
    const target = this.pendingTarget?.value ?? confirmed
    if (target !== undefined) {
      this.service.updateCharacteristic(Characteristic.SecuritySystemTargetState, target)
    }
    this.setFault(current === undefined || partition.needsClearIssuesPrompt || partition.isMalfunctioning)
  }

  applyEvent(event: DeviceEvent): void {
    if (event.partitionState !== undefined) {
      this.update({ ...this.current, state: event.partitionState, desiredState: event.partitionState, hasActiveAlarm: false })
      return
    }
    if (event.alarm === 'triggered') {
      this.update({ ...this.current, hasActiveAlarm: true })
    } else if (event.alarm === 'cancelled') {
      this.update({ ...this.current, hasActiveAlarm: false })
    } else if (event.alarm === 'pending') {
      this.deps.log.info(`"${this.current.name}": alarm pending`)
    }
  }

  setFault(on: boolean): void {
    const { Characteristic } = this.deps.hap
    this.service.updateCharacteristic(Characteristic.StatusFault, on ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT)
  }

  async setTargetState(value: number): Promise<void> {
    const { hap, log, client, armingModes } = this.deps
    const mode = targetToArmMode(value)
    if (!mode) {
      throw new hap.HapStatusError(hap.HAPStatus.INVALID_VALUE_IN_REQUEST)
    }
    this.pendingTarget = { value, since: Date.now() }
    try {
      if (mode === 'disarm') {
        await client.disarm(this.current.id)
      } else {
        await client.arm(this.current, mode, armingModes[mode])
      }
    } catch (error) {
      this.pendingTarget = undefined
      log.error(`Failed to ${mode === 'disarm' ? 'disarm' : `arm (${mode})`} "${this.current.name}": ${describeError(error)}`)
      throw new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    if (value === HAP_SECURITY.DISARMED && this.lastKnownCurrent === HAP_SECURITY.ALARM_TRIGGERED) {
      this.update({ ...this.current, hasActiveAlarm: false })
    }
  }
}
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run test/platform/partition.test.ts && npm run lint && npm run build`
Expected: PASS, lint clean, build clean (the `homebridge` type import resolves because `homebridge` is a devDependency).

- [ ] **Step 7: Commit**

```bash
git add src/platform/accessory-types.ts src/platform/partition.ts test/helpers/hap.ts test/platform/partition.test.ts
git commit -m "feat(platform): add SecuritySystem partition accessory"
```

---

### Task 16: Sensor accessory

**Files:**
- Create: `src/platform/sensor.ts`
- Create: `test/platform/sensor.test.ts`

**Interfaces:**
- Produces: `class SensorAccessory { constructor(deps: AccessoryContext, accessory: AccessoryLike, sensor: Sensor, kind: SensorServiceKind); readonly id: string; readonly kind: SensorServiceKind; readonly sensorKind: SensorKind; update(sensor: Sensor): void; applyEvent(event: DeviceEvent): void; setFault(on: boolean): void; get sensor(): Sensor }`.

- [ ] **Step 1: Write the failing tests**

`test/platform/sensor.test.ts`:

```ts
import type { Sensor } from '../../src/api/types.js'
import { describe, expect, it } from 'vitest'
import { SensorState, silentLogger } from '../../src/api/types.js'
import { SensorAccessory } from '../../src/platform/sensor.js'
import { hap, makeAccessory, value } from '../helpers/hap.js'

function sensor(overrides: Partial<Sensor> = {}): Sensor {
  return { id: '1-2', kind: 'sensor', name: 'Front Door', deviceType: 1, state: SensorState.Closed, isBypassed: false, isMalfunctioning: false, lowBattery: false, batteryLevel: null, ...overrides }
}

function build(s: Sensor, kind: Parameters<typeof SensorAccessory>[3] = 'contact') {
  const accessory = makeAccessory(s.name, s.id)
  const handler = new SensorAccessory({ hap, log: silentLogger }, accessory, s, kind)
  return { accessory, handler }
}

describe('SensorAccessory', () => {
  it('creates a ContactSensor with status characteristics', () => {
    const { accessory, handler } = build(sensor({ state: SensorState.Open, lowBattery: true, isMalfunctioning: true, isBypassed: true }))
    const service = accessory.getService(hap.Service.ContactSensor)!
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
    expect(value(service, hap.Characteristic.StatusLowBattery)).toBe(1)
    expect(value(service, hap.Characteristic.StatusFault)).toBe(1)
    expect(value(service, hap.Characteristic.StatusActive)).toBe(false)
    expect(accessory.getService(hap.Service.Battery)).toBeUndefined()
    expect(accessory.context).toMatchObject({ id: '1-2', kind: 'contact' })
    handler.update(sensor({ state: SensorState.Closed }))
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(0)
    expect(value(service, hap.Characteristic.StatusActive)).toBe(true)
  })

  it('adds a Battery service when a level is reported', () => {
    const { accessory } = build(sensor({ batteryLevel: 42, lowBattery: false }))
    const battery = accessory.getService(hap.Service.Battery)!
    expect(value(battery, hap.Characteristic.BatteryLevel)).toBe(42)
    expect(value(battery, hap.Characteristic.StatusLowBattery)).toBe(0)
  })

  it('maps motion, smoke, co and leak kinds', () => {
    const motion = build(sensor({ deviceType: 2, state: SensorState.Active }), 'motion')
    expect(value(motion.accessory.getService(hap.Service.MotionSensor)!, hap.Characteristic.MotionDetected)).toBe(true)
    const smoke = build(sensor({ deviceType: 5, state: SensorState.Open }), 'smoke')
    expect(value(smoke.accessory.getService(hap.Service.SmokeSensor)!, hap.Characteristic.SmokeDetected)).toBe(1)
    const co = build(sensor({ deviceType: 6, state: SensorState.Closed }), 'co')
    expect(value(co.accessory.getService(hap.Service.CarbonMonoxideSensor)!, hap.Characteristic.CarbonMonoxideDetected)).toBe(0)
    const leak = build(sensor({ kind: 'water', deviceType: null, state: SensorState.Wet }), 'leak')
    expect(value(leak.accessory.getService(hap.Service.LeakSensor)!, hap.Characteristic.LeakDetected)).toBe(1)
  })

  it('removes a stale service of another kind', () => {
    const accessory = makeAccessory('Front Door', '1-2')
    accessory.addService(hap.Service.MotionSensor, 'Front Door')
    new SensorAccessory({ hap, log: silentLogger }, accessory, sensor(), 'contact')
    expect(accessory.getService(hap.Service.MotionSensor)).toBeUndefined()
    expect(accessory.getService(hap.Service.ContactSensor)).toBeDefined()
  })

  it('applies websocket events for state, bypass, and tamper', () => {
    const { accessory, handler } = build(sensor())
    const service = accessory.getService(hap.Service.ContactSensor)!
    handler.applyEvent({ deviceId: '1-2', eventType: 15, sensorState: SensorState.Open })
    expect(value(service, hap.Characteristic.ContactSensorState)).toBe(1)
    handler.applyEvent({ deviceId: '1-2', eventType: 13, bypassed: true })
    expect(value(service, hap.Characteristic.StatusActive)).toBe(false)
    handler.applyEvent({ deviceId: '1-2', eventType: 7, tampered: true })
    expect(value(service, hap.Characteristic.StatusTampered)).toBe(1)
    handler.applyEvent({ deviceId: '1-2', eventType: 0, sensorState: SensorState.Closed })
    expect(value(service, hap.Characteristic.StatusTampered)).toBe(0)
    expect(handler.sensor.state).toBe(SensorState.Closed)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/platform/sensor.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/platform/sensor.ts**

```ts
import type { Service, WithUUID } from 'homebridge'
import type { DeviceEvent, Sensor, SensorKind } from '../api/types.js'
import type { AccessoryContext, AccessoryLike } from './accessory-types.js'
import type { SensorServiceKind } from './mapping.js'
import { PLUGIN_VERSION } from '../settings.js'
import { carbonMonoxideDetected, contactSensorState, leakDetected, motionDetected, smokeDetected } from './mapping.js'

const MODEL: Record<SensorServiceKind, string> = {
  contact: 'Contact Sensor',
  motion: 'Motion Sensor',
  smoke: 'Smoke Detector',
  co: 'Carbon Monoxide Detector',
  leak: 'Water Sensor',
}

export class SensorAccessory {
  readonly id: string
  readonly sensorKind: SensorKind
  private readonly service: Service
  private current: Sensor

  constructor(private readonly deps: AccessoryContext, private readonly accessory: AccessoryLike, sensor: Sensor, readonly kind: SensorServiceKind) {
    this.id = sensor.id
    this.sensorKind = sensor.kind
    this.current = sensor
    const { Service, Characteristic } = deps.hap

    accessory.context.id = sensor.id
    accessory.context.kind = kind
    accessory.context.name = sensor.name
    accessory.context.sensorKind = sensor.kind

    const info = accessory.getService(Service.AccessoryInformation) ?? accessory.addService(Service.AccessoryInformation)
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Alarm.com')
      .setCharacteristic(Characteristic.Model, MODEL[kind])
      .setCharacteristic(Characteristic.SerialNumber, sensor.id)
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION)

    const wanted = this.serviceType(kind)
    for (const other of ['contact', 'motion', 'smoke', 'co', 'leak'] as SensorServiceKind[]) {
      const type = this.serviceType(other)
      const existing = accessory.getService(type)
      if (existing && type !== wanted) {
        accessory.removeService(existing)
      }
    }
    this.service = accessory.getService(wanted) ?? accessory.addService(wanted, sensor.name)
    this.service.setCharacteristic(Characteristic.Name, sensor.name)
    this.update(sensor)
  }

  get sensor(): Sensor {
    return this.current
  }

  update(sensor: Sensor): void {
    const { Service, Characteristic } = this.deps.hap
    this.current = sensor
    this.applyState(sensor.state)
    this.service.updateCharacteristic(Characteristic.StatusLowBattery, sensor.lowBattery ? 1 : 0)
    this.service.updateCharacteristic(Characteristic.StatusActive, !sensor.isBypassed)
    this.setFault(sensor.isMalfunctioning)
    if (sensor.batteryLevel !== null) {
      const battery = this.accessory.getService(Service.Battery) ?? this.accessory.addService(Service.Battery, `${sensor.name} Battery`)
      battery.updateCharacteristic(Characteristic.BatteryLevel, Math.max(0, Math.min(100, sensor.batteryLevel)))
      battery.updateCharacteristic(Characteristic.StatusLowBattery, sensor.lowBattery ? 1 : 0)
      battery.updateCharacteristic(Characteristic.ChargingState, Characteristic.ChargingState.NOT_CHARGEABLE)
    }
  }

  applyEvent(event: DeviceEvent): void {
    const { Characteristic } = this.deps.hap
    if (event.sensorState !== undefined) {
      this.service.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.NOT_TAMPERED)
      this.update({ ...this.current, state: event.sensorState })
    }
    if (event.bypassed !== undefined) {
      this.update({ ...this.current, isBypassed: event.bypassed })
    }
    if (event.tampered) {
      this.service.updateCharacteristic(Characteristic.StatusTampered, Characteristic.StatusTampered.TAMPERED)
      this.deps.log.warn(`"${this.current.name}" reported tamper`)
    }
  }

  setFault(on: boolean): void {
    const { Characteristic } = this.deps.hap
    this.service.updateCharacteristic(Characteristic.StatusFault, on ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT)
  }

  private applyState(state: Sensor['state']): void {
    const { Characteristic } = this.deps.hap
    switch (this.kind) {
      case 'contact':
        this.service.updateCharacteristic(Characteristic.ContactSensorState, contactSensorState(state))
        break
      case 'motion':
        this.service.updateCharacteristic(Characteristic.MotionDetected, motionDetected(state))
        break
      case 'smoke':
        this.service.updateCharacteristic(Characteristic.SmokeDetected, smokeDetected(state))
        break
      case 'co':
        this.service.updateCharacteristic(Characteristic.CarbonMonoxideDetected, carbonMonoxideDetected(state))
        break
      case 'leak':
        this.service.updateCharacteristic(Characteristic.LeakDetected, leakDetected(state))
        break
    }
  }

  private serviceType(kind: SensorServiceKind): WithUUID<typeof Service> {
    const { Service } = this.deps.hap
    switch (kind) {
      case 'contact': return Service.ContactSensor
      case 'motion': return Service.MotionSensor
      case 'smoke': return Service.SmokeSensor
      case 'co': return Service.CarbonMonoxideSensor
      case 'leak': return Service.LeakSensor
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/platform && npm run lint`
Expected: PASS, lint clean. If the "stale service" test fails because `getService` returns the AccessoryInformation service, check the loop only touches the five sensor service types.

- [ ] **Step 5: Commit**

```bash
git add src/platform/sensor.ts test/platform/sensor.test.ts
git commit -m "feat(platform): add sensor accessories for contact, motion, smoke, CO, and leak"
```

---

### Task 17: Accessory registry plan

**Files:**
- Create: `src/platform/registry.ts`
- Create: `test/platform/registry.test.ts`

**Interfaces:**
- Produces: `type DeviceKind = 'partition' | SensorServiceKind`, `interface PlannedDevice { id: string; name: string; kind: DeviceKind; device: Partition | Sensor }`, `interface RegistryPlan { add: PlannedDevice[]; keep: PlannedDevice[]; recreate: PlannedDevice[]; remove: string[]; skipped: Array<{ id: string; name: string; reason: string }> }`, `planAccessories(snapshot: DeviceSnapshot, existing: Map<string, { kind: string }>, ignoredDevices: string[]): RegistryPlan` where `existing` is keyed by device id.

- [ ] **Step 1: Write the failing test**

`test/platform/registry.test.ts`:

```ts
import type { DeviceSnapshot, Partition, Sensor } from '../../src/api/types.js'
import { describe, expect, it } from 'vitest'
import { PartitionState, SensorState } from '../../src/api/types.js'
import { planAccessories } from '../../src/platform/registry.js'

const partition: Partition = { id: '1-1', name: 'Home', state: PartitionState.Disarmed, desiredState: PartitionState.Disarmed, hasActiveAlarm: false, needsClearIssuesPrompt: false, isMalfunctioning: false, hideForceBypass: false, armingOptions: { stay: [], away: [], night: [] }, supportsNightArming: false }
const contact: Sensor = { id: '1-2', kind: 'sensor', name: 'Door', deviceType: 1, state: SensorState.Closed, isBypassed: false, isMalfunctioning: false, lowBattery: false, batteryLevel: null }
const motion: Sensor = { ...contact, id: '1-3', name: 'Motion', deviceType: 2, state: SensorState.Idle }
const fob: Sensor = { ...contact, id: '1-4', name: 'Fob', deviceType: 9, state: SensorState.Unknown }
const snapshot: DeviceSnapshot = { system: { id: 's', name: 'Home', partitionIds: ['1-1'], sensorIds: ['1-2', '1-3', '1-4'], waterSensorIds: [] }, partitions: [partition], sensors: [contact, motion, fob] }

describe('planAccessories', () => {
  it('adds everything on a cold start and skips unsupported devices with a reason', () => {
    const plan = planAccessories(snapshot, new Map(), [])
    expect(plan.add.map(d => [d.id, d.kind])).toEqual([['1-1', 'partition'], ['1-2', 'contact'], ['1-3', 'motion']])
    expect(plan.keep).toEqual([])
    expect(plan.remove).toEqual([])
    expect(plan.skipped).toEqual([{ id: '1-4', name: 'Fob', reason: 'unsupported device type 9' }])
  })

  it('keeps cached accessories, removes vanished ones, and recreates on kind change', () => {
    const existing = new Map([
      ['1-1', { kind: 'partition' }],
      ['1-2', { kind: 'motion' }],
      ['1-9', { kind: 'contact' }],
    ])
    const plan = planAccessories(snapshot, existing, [])
    expect(plan.keep.map(d => d.id)).toEqual(['1-1'])
    expect(plan.recreate.map(d => [d.id, d.kind])).toEqual([['1-2', 'contact']])
    expect(plan.add.map(d => d.id)).toEqual(['1-3'])
    expect(plan.remove).toEqual(['1-9'])
  })

  it('treats ignored devices as removed and never adds them', () => {
    const plan = planAccessories(snapshot, new Map([['1-3', { kind: 'motion' }]]), ['1-3', '1-2'])
    expect(plan.add.map(d => d.id)).toEqual(['1-1'])
    expect(plan.remove).toEqual(['1-3'])
    expect(plan.skipped).toEqual([
      { id: '1-2', name: 'Door', reason: 'ignored by config' },
      { id: '1-3', name: 'Motion', reason: 'ignored by config' },
      { id: '1-4', name: 'Fob', reason: 'unsupported device type 9' },
    ])
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/platform/registry.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/platform/registry.ts**

```ts
import type { DeviceSnapshot, Partition, Sensor } from '../api/types.js'
import type { SensorServiceKind } from './mapping.js'
import { sensorServiceKind } from './mapping.js'

export type DeviceKind = 'partition' | SensorServiceKind

export interface PlannedDevice {
  id: string
  name: string
  kind: DeviceKind
  device: Partition | Sensor
}

export interface RegistryPlan {
  add: PlannedDevice[]
  keep: PlannedDevice[]
  recreate: PlannedDevice[]
  remove: string[]
  skipped: Array<{ id: string, name: string, reason: string }>
}

export function planAccessories(snapshot: DeviceSnapshot, existing: Map<string, { kind: string }>, ignoredDevices: string[]): RegistryPlan {
  const ignored = new Set(ignoredDevices)
  const plan: RegistryPlan = { add: [], keep: [], recreate: [], remove: [], skipped: [] }
  const wanted: PlannedDevice[] = []

  for (const partition of snapshot.partitions) {
    if (ignored.has(partition.id)) {
      plan.skipped.push({ id: partition.id, name: partition.name, reason: 'ignored by config' })
      continue
    }
    wanted.push({ id: partition.id, name: partition.name, kind: 'partition', device: partition })
  }
  for (const sensor of snapshot.sensors) {
    if (ignored.has(sensor.id)) {
      plan.skipped.push({ id: sensor.id, name: sensor.name, reason: 'ignored by config' })
      continue
    }
    const kind = sensorServiceKind(sensor)
    if (!kind) {
      plan.skipped.push({ id: sensor.id, name: sensor.name, reason: `unsupported device type ${sensor.deviceType ?? 'unknown'}` })
      continue
    }
    wanted.push({ id: sensor.id, name: sensor.name, kind, device: sensor })
  }

  const wantedIds = new Set(wanted.map(d => d.id))
  for (const device of wanted) {
    const cached = existing.get(device.id)
    if (!cached) {
      plan.add.push(device)
    } else if (cached.kind === device.kind) {
      plan.keep.push(device)
    } else {
      plan.recreate.push(device)
    }
  }
  for (const id of existing.keys()) {
    if (!wantedIds.has(id)) {
      plan.remove.push(id)
    }
  }
  return plan
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/platform/registry.test.ts && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/platform/registry.ts test/platform/registry.test.ts
git commit -m "feat(platform): plan accessory add/keep/recreate/remove from a snapshot"
```

---

### Task 18: Platform wiring and plugin entry point

**Files:**
- Create: `src/platform/platform.ts`
- Create: `src/index.ts`
- Create: `test/helpers/fake-homebridge.ts`
- Create: `test/platform/platform.test.ts`

**Interfaces:**
- Produces: `class AlarmDotComPlatform implements DynamicPlatformPlugin { constructor(log: Logging, config: PlatformConfig, api: API, deps?: PlatformDeps); configureAccessory(accessory: PlatformAccessory): void; start(): Promise<void>; shutdown(): void; reconcile(): Promise<void>; readonly handlers: Map<string, PartitionAccessory | SensorAccessory> }`, `interface PlatformDeps { fetch?: FetchLike; WebSocketImpl?: WebSocketConstructor; storagePath?: string }`, `LOGIN_RETRY_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000]`, `UNKNOWN_DEVICE_RECONCILE_DELAY_MS = 30_000`, `SINGLE_DEVICE_REFRESH_DELAY_MS = 2_000`.
- `src/index.ts` default export registers the platform.

- [ ] **Step 1: Write test/helpers/fake-homebridge.ts**

```ts
import type { API, Logging, PlatformAccessory } from 'homebridge'
import { EventEmitter } from 'node:events'
import { vi } from 'vitest'
import { hap } from './hap.js'

class FakePlatformAccessory {
  readonly UUID: string
  readonly displayName: string
  context: Record<string, unknown> = {}
  private readonly raw: InstanceType<typeof hap.Accessory>

  constructor(displayName: string, uuid: string) {
    this.displayName = displayName
    this.UUID = uuid
    this.raw = new hap.Accessory(displayName, uuid)
  }

  getService(s: any) {
    return this.raw.getService(s)
  }

  addService(s: any, name?: string) {
    return this.raw.addService(s, name ?? this.displayName)
  }

  removeService(s: any) {
    this.raw.removeService(s)
  }
}

export function fakeHomebridge(storagePath: string) {
  const emitter = new EventEmitter()
  const registered: PlatformAccessory[] = []
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    registerPlatformAccessories: vi.fn((_p: string, _n: string, list: PlatformAccessory[]) => registered.push(...list)),
    unregisterPlatformAccessories: vi.fn((_p: string, _n: string, list: PlatformAccessory[]) => {
      for (const a of list) {
        const i = registered.indexOf(a)
        if (i >= 0) {
          registered.splice(i, 1)
        }
      }
    }),
    updatePlatformAccessories: vi.fn(),
    on: (event: string, cb: () => void) => emitter.on(event, cb),
    user: { storagePath: () => storagePath },
  } as unknown as API
  const log = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), log: vi.fn() }) as unknown as Logging
  return { api, log, emitter, registered }
}
```

- [ ] **Step 2: Write the failing tests**

`test/platform/platform.test.ts`:

```ts
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthStore } from '../../src/api/auth-store.js'
import { AlarmDotComPlatform } from '../../src/platform/platform.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fakeHomebridge } from '../helpers/fake-homebridge.js'
import { FakeSocket } from '../helpers/fake-socket.js'
import { fixture } from '../helpers/fixtures.js'
import { hap } from '../helpers/hap.js'
import { LOGIN_PATH, standardRoutes } from '../helpers/routes.js'

let storage: string

beforeEach(async () => {
  vi.useFakeTimers()
  FakeSocket.reset()
  storage = await mkdtemp(join(tmpdir(), 'adc-platform-'))
})
afterEach(() => vi.useRealTimers())

function routesWithSocket(extra = standardRoutes()) {
  extra.push(
    { path: '/web/api/websockets/token', reply: { json: { value: 'TOK', metaData: { endpoint: 'wss://webskt.alarm.com:8443' }, errors: [] }, headers: { 'content-type': 'application/json' } } },
    { path: '/web/KeepAlive.aspx', reply: { text: 'OK' } },
    { path: '/web/api/devices/sensors/103238342-2', reply: { json: { data: fixture<{ data: unknown[] }>('sensors.json').data[0] } } },
  )
  return extra
}

async function boot(config: Record<string, unknown> = {}, routes = routesWithSocket()) {
  const fake = createFakeFetch(routes)
  const hb = fakeHomebridge(storage)
  const platform = new AlarmDotComPlatform(hb.log, { platform: 'AlarmDotCom', username: 'user@example.com', password: 'pw', ...config } as any, hb.api, { fetch: fake.fetch, WebSocketImpl: FakeSocket as any })
  await platform.start()
  await vi.advanceTimersByTimeAsync(0)
  return { platform, ...hb, ...fake }
}

describe('AlarmDotComPlatform', () => {
  it('registers partition and supported sensors, skipping the key fob', async () => {
    const { registered, log } = await boot()
    expect(registered.map(a => a.displayName).sort()).toEqual(['Front Door', 'Hall Smoke', 'Home', 'Laundry Leak', 'Living Room Motion'])
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Key Fob'))
  })

  it('honours ignoredDevices and restores cached accessories without duplicates', async () => {
    const first = await boot({ ignoredDevices: ['103238342-4'] })
    expect(first.registered.map(a => a.displayName)).not.toContain('Hall Smoke')
    first.platform.shutdown()

    const fake = createFakeFetch(routesWithSocket())
    const hb = fakeHomebridge(storage)
    const platform = new AlarmDotComPlatform(hb.log, { platform: 'AlarmDotCom', username: 'user@example.com', password: 'pw' } as any, hb.api, { fetch: fake.fetch, WebSocketImpl: FakeSocket as any })
    for (const cached of first.registered) {
      platform.configureAccessory(cached)
    }
    await platform.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(hb.api.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect((hb.api.registerPlatformAccessories as any).mock.calls[0][2].map((a: any) => a.displayName)).toEqual(['Hall Smoke'])
    platform.shutdown()
  })

  it('applies websocket events to accessories and refreshes on unmapped events', async () => {
    const { platform, registered, calls } = await boot()
    const socket = FakeSocket.instances[0]
    socket.serverOpen()
    socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, EventType: 15, EventValue: 0 })
    const door = registered.find(a => a.displayName === 'Front Door')!
    expect(door.getService(hap.Service.ContactSensor)!.getCharacteristic(hap.Characteristic.ContactSensorState).value).toBe(1)
    socket.serverMessage({ EventDateUtc: 'x', UnitId: 103238342, DeviceId: 2, EventType: 100, EventValue: 0 })
    await vi.advanceTimersByTimeAsync(2_500)
    expect(calls.some(c => c.url.pathname === '/web/api/devices/sensors/103238342-2')).toBe(true)
    platform.shutdown()
  })

  it('reconciles after a websocket reconnect', async () => {
    const { platform, calls } = await boot()
    const before = calls.filter(c => c.url.pathname === '/web/api/systems/systems/13276704').length
    FakeSocket.instances[0].serverOpen()
    FakeSocket.instances[0].serverClose(1006)
    await vi.advanceTimersByTimeAsync(10_000)
    FakeSocket.instances[1].serverOpen()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.filter(c => c.url.pathname === '/web/api/systems/systems/13276704').length).toBe(before + 1)
    platform.shutdown()
  })

  it('logs a remedy and stops on invalid credentials', async () => {
    const { log, registered, calls } = await boot({}, routesWithSocket(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' })))
    expect(registered).toHaveLength(0)
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/username or password/i))
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls.filter(c => c.method === 'POST' && c.url.pathname === LOGIN_PATH)).toHaveLength(1)
  })

  it('persists rotated tokens and seeds auth.json from config.twoFactorToken', async () => {
    const routes = routesWithSocket(standardRoutes({ sessionCookies: ['afg=AFGKEY; path=/', 'twoFactorAuthenticationId=ROTATED; path=/'] }))
    const { platform } = await boot({ twoFactorToken: 'SEED' }, routes)
    let stored = await new AuthStore(storage).load('user@example.com')
    for (let i = 0; i < 50 && stored?.token !== 'ROTATED'; i++) {
      await vi.advanceTimersByTimeAsync(10)
      stored = await new AuthStore(storage).load('user@example.com')
    }
    expect(stored?.token).toBe('ROTATED')
    platform.shutdown()
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run test/platform/platform.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 4: Write src/platform/platform.ts**

```ts
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'
import type { FetchLike } from '../api/http.js'
import type { DeviceEvent, DeviceSnapshot, Logger } from '../api/types.js'
import type { WebSocketConstructor } from '../api/websocket.js'
import type { PluginConfig } from './config.js'
import type { PlannedDevice } from './registry.js'
import { hostname } from 'node:os'
import { AuthStore } from '../api/auth-store.js'
import { AlarmDotComClient, describeError } from '../api/client.js'
import { AccountLockedError, InvalidCredentialsError, MfaSetupRequiredError, OtpRequiredError } from '../api/errors.js'
import { EventStream } from '../api/websocket.js'
import { PLATFORM_NAME, PLUGIN_NAME, USER_AGENT } from '../settings.js'
import { parseConfig } from './config.js'
import { PartitionAccessory } from './partition.js'
import { planAccessories } from './registry.js'
import { SensorAccessory } from './sensor.js'

export interface PlatformDeps {
  fetch?: FetchLike
  WebSocketImpl?: WebSocketConstructor
  storagePath?: string
}

export const LOGIN_RETRY_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000, 600_000]
export const UNKNOWN_DEVICE_RECONCILE_DELAY_MS = 30_000
export const SINGLE_DEVICE_REFRESH_DELAY_MS = 2_000

type Handler = PartitionAccessory | SensorAccessory

export class AlarmDotComPlatform implements DynamicPlatformPlugin {
  readonly handlers = new Map<string, Handler>()
  private readonly cached = new Map<string, PlatformAccessory>()
  private readonly config?: PluginConfig
  private readonly logger: Logger
  private client?: AlarmDotComClient
  private stream?: EventStream
  private authStore?: AuthStore
  private reconcileTimer?: NodeJS.Timeout
  private pollTimer?: NodeJS.Timeout
  private pendingReconcile?: NodeJS.Timeout
  private readonly pendingRefresh = new Map<string, NodeJS.Timeout>()
  private stopped = false

  constructor(
    private readonly log: Logging,
    rawConfig: PlatformConfig,
    private readonly api: API,
    private readonly deps: PlatformDeps = {},
  ) {
    this.logger = {
      debug: (m, ...a) => log.debug(m, ...a),
      info: (m, ...a) => log.info(m, ...a),
      warn: (m, ...a) => log.warn(m, ...a),
      error: (m, ...a) => log.error(m, ...a),
    }
    try {
      this.config = parseConfig(rawConfig as Record<string, unknown>)
    } catch (error) {
      log.error(describeError(error))
      return
    }
    if (this.config.logLevel !== 'debug') {
      this.logger.debug = () => {}
    }
    api.on('didFinishLaunching', () => {
      void this.start()
    })
    api.on('shutdown', () => this.shutdown())
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory)
  }

  async start(): Promise<void> {
    if (!this.config) {
      return
    }
    const config = this.config
    const storagePath = this.deps.storagePath ?? this.api.user.storagePath()
    this.authStore = new AuthStore(storagePath)
    let stored = await this.authStore.load(config.username)
    if (!stored && config.twoFactorToken) {
      stored = await this.authStore.save(config.username, { token: config.twoFactorToken, deviceName: `Homebridge (${hostname()})` })
      this.log.info('Imported the two-factor token from config into auth.json')
    }

    const client = new AlarmDotComClient({
      username: config.username,
      password: config.password,
      twoFactorToken: stored?.token,
      fetch: this.deps.fetch,
      logger: this.logger,
      userAgent: USER_AGENT,
      onTwoFactorTokenChange: (token) => {
        void this.authStore?.save(config.username, { token }).catch(err => this.log.warn(`Could not save rotated two-factor token: ${describeError(err)}`))
      },
    })
    this.client = client
    client.on('contextReloaded', () => this.stream?.reconnect())
    client.on('sessionRenewed', () => this.log.info('Alarm.com session renewed'))

    const loggedIn = await this.loginWithRetry(client)
    if (!loggedIn || this.stopped) {
      return
    }
    await this.reconcile()
    client.startSessionUpkeep()

    this.stream = new EventStream({
      getUrl: () => client.getWebSocketUrl(),
      logger: this.logger,
      WebSocketImpl: this.deps.WebSocketImpl,
    })
    this.stream.on('event', (event: DeviceEvent) => this.handleEvent(event))
    this.stream.on('connected', () => this.stopPolling())
    this.stream.on('reconnected', () => {
      void this.reconcile()
    })
    this.stream.on('fallback', () => this.startPolling())
    this.stream.on('authError', (error: unknown) => this.log.warn(`Live updates could not authenticate: ${describeError(error)}`))
    this.stream.start()

    this.reconcileTimer = setInterval(() => {
      void this.reconcile()
    }, config.reconcileIntervalMinutes * 60_000)
    this.reconcileTimer.unref()
  }

  shutdown(): void {
    this.stopped = true
    this.stream?.stop()
    this.client?.stopSessionUpkeep()
    this.stopPolling()
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
    }
    if (this.pendingReconcile) {
      clearTimeout(this.pendingReconcile)
    }
    for (const timer of this.pendingRefresh.values()) {
      clearTimeout(timer)
    }
    this.pendingRefresh.clear()
  }

  async reconcile(): Promise<void> {
    if (!this.client || this.stopped) {
      return
    }
    try {
      const snapshot = await this.client.getSnapshot()
      this.applySnapshot(snapshot)
      this.setAllFault(false)
    } catch (error) {
      this.log.error(`Could not refresh Alarm.com devices: ${describeError(error)}`)
      this.setAllFault(true)
    }
  }

  private async loginWithRetry(client: AlarmDotComClient): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) {
        return false
      }
      try {
        await client.login()
        return true
      } catch (error) {
        const remedy = this.remedyFor(error)
        if (remedy) {
          this.log.error(remedy)
          this.setAllFault(true)
          return false
        }
        const delay = LOGIN_RETRY_SCHEDULE_MS[Math.min(attempt, LOGIN_RETRY_SCHEDULE_MS.length - 1)]
        this.log.warn(`Alarm.com sign-in failed (${describeError(error)}); retrying in ${Math.round(delay / 1000)}s`)
        this.setAllFault(true)
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, delay)
          t.unref()
        })
      }
    }
  }

  private remedyFor(error: unknown): string | undefined {
    if (error instanceof InvalidCredentialsError) {
      return 'Alarm.com rejected the username or password. Update the plugin settings and restart Homebridge.'
    }
    if (error instanceof AccountLockedError) {
      return 'Alarm.com has locked this account after too many failed sign-ins. Wait a while, then restart Homebridge.'
    }
    if (error instanceof MfaSetupRequiredError) {
      return 'Alarm.com requires two-factor authentication on this account. Enable it at alarm.com, then open the plugin settings and click Sign in.'
    }
    if (error instanceof OtpRequiredError) {
      return 'Alarm.com needs a one-time verification code for this device. Open the plugin settings and click Sign in (or run: npx homebridge-alarm-dot-com login).'
    }
    return undefined
  }

  private applySnapshot(snapshot: DeviceSnapshot): void {
    if (!this.config) {
      return
    }
    const existing = new Map<string, { kind: string }>()
    for (const accessory of this.cached.values()) {
      const id = accessory.context.id as string | undefined
      const kind = accessory.context.kind as string | undefined
      if (id && kind) {
        existing.set(id, { kind })
      }
    }
    const plan = planAccessories(snapshot, existing, this.config.ignoredDevices)

    for (const skipped of plan.skipped) {
      if (!this.handlers.has(skipped.id)) {
        this.log.info(`Skipping "${skipped.name}" (${skipped.id}): ${skipped.reason}`)
      }
    }
    const toRemove = [...plan.remove, ...plan.recreate.map(d => d.id)]
      .map(id => this.accessoryFor(id))
      .filter((a): a is PlatformAccessory => a !== undefined)
    if (toRemove.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove)
      for (const accessory of toRemove) {
        this.cached.delete(accessory.UUID)
        this.handlers.delete(accessory.context.id as string)
      }
    }

    const created: PlatformAccessory[] = []
    for (const device of [...plan.add, ...plan.recreate]) {
      const accessory = new this.api.platformAccessory(device.name, this.uuidFor(device.id))
      this.attachHandler(accessory, device)
      this.cached.set(accessory.UUID, accessory)
      created.push(accessory)
    }
    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created)
      this.log.info(`Added ${created.length} accessor${created.length === 1 ? 'y' : 'ies'}`)
    }

    for (const device of plan.keep) {
      const handler = this.handlers.get(device.id)
      if (handler) {
        handler.update(device.device as never)
      } else {
        const accessory = this.accessoryFor(device.id)
        if (accessory) {
          this.attachHandler(accessory, device)
        }
      }
    }
  }

  private attachHandler(accessory: PlatformAccessory, device: PlannedDevice): void {
    const context = { hap: this.api.hap, log: this.logger }
    const handler = device.kind === 'partition'
      ? new PartitionAccessory({ ...context, client: this.client!, armingModes: this.config!.armingModes }, accessory, device.device as never)
      : new SensorAccessory(context, accessory, device.device as never, device.kind)
    this.handlers.set(device.id, handler)
  }

  private handleEvent(event: DeviceEvent): void {
    const handler = this.handlers.get(event.deviceId)
    if (!handler) {
      this.logger.debug(`Event ${event.eventType} for unknown device ${event.deviceId}; scheduling a full refresh`)
      this.scheduleReconcile(UNKNOWN_DEVICE_RECONCILE_DELAY_MS)
      return
    }
    const carriesState = event.partitionState !== undefined || event.alarm !== undefined || event.sensorState !== undefined || event.bypassed !== undefined || event.tampered
    if (carriesState) {
      handler.applyEvent(event)
      return
    }
    this.scheduleRefresh(handler)
  }

  private scheduleRefresh(handler: Handler): void {
    if (this.pendingRefresh.has(handler.id)) {
      return
    }
    const timer = setTimeout(async () => {
      this.pendingRefresh.delete(handler.id)
      if (!this.client) {
        return
      }
      try {
        if (handler instanceof PartitionAccessory) {
          handler.update(await this.client.getPartition(handler.id))
        } else {
          handler.update(await this.client.getSensor(handler.id, handler.sensorKind))
        }
      } catch (error) {
        this.log.warn(`Could not refresh ${handler.id}: ${describeError(error)}`)
      }
    }, SINGLE_DEVICE_REFRESH_DELAY_MS)
    timer.unref()
    this.pendingRefresh.set(handler.id, timer)
  }

  private scheduleReconcile(delayMs: number): void {
    if (this.pendingReconcile) {
      return
    }
    this.pendingReconcile = setTimeout(() => {
      this.pendingReconcile = undefined
      void this.reconcile()
    }, delayMs)
    this.pendingReconcile.unref()
  }

  private startPolling(): void {
    if (this.pollTimer || !this.config) {
      return
    }
    this.log.warn(`Polling Alarm.com every ${this.config.pollIntervalSeconds}s until live updates recover`)
    this.pollTimer = setInterval(() => {
      void this.reconcile()
    }, this.config.pollIntervalSeconds * 1000)
    this.pollTimer.unref()
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private setAllFault(on: boolean): void {
    for (const handler of this.handlers.values()) {
      handler.setFault(on)
    }
  }

  private uuidFor(id: string): string {
    return this.api.hap.uuid.generate(`alarm-dot-com:${id}`)
  }

  private accessoryFor(id: string): PlatformAccessory | undefined {
    return this.cached.get(this.uuidFor(id))
  }
}
```

- [ ] **Step 5: Write src/index.ts**

```ts
import type { API } from 'homebridge'
import { AlarmDotComPlatform } from './platform/platform.js'
import { PLATFORM_NAME } from './settings.js'

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, AlarmDotComPlatform)
}
```

- [ ] **Step 6: Run tests, lint, build**

Run: `npx vitest run && npm run lint && npm run build`
Expected: all PASS, lint clean, `dist/index.js` present. If the "restores cached accessories" test registers duplicates, check that `configureAccessory` runs before `didFinishLaunching` and that `attachHandler` is used for `plan.keep` entries without a handler.

- [ ] **Step 7: Commit**

```bash
git add src/platform/platform.ts src/index.ts test/helpers/fake-homebridge.ts test/platform/platform.test.ts
git commit -m "feat(platform): wire discovery, live events, reconcile, and retries"
```

---

### Task 19: config.schema.json

**Files:**
- Create: `config.schema.json`

- [ ] **Step 1: Write config.schema.json**

```json
{
  "pluginAlias": "AlarmDotCom",
  "pluginType": "platform",
  "singular": true,
  "customUi": true,
  "customUiPath": "./homebridge-ui",
  "headerDisplay": "Sign in with the button above to enrol this Homebridge as a trusted device. The one-time code is only needed once.",
  "schema": {
    "type": "object",
    "properties": {
      "name": { "title": "Name", "type": "string", "default": "Alarm.com", "required": true },
      "username": { "title": "Alarm.com username", "type": "string", "required": true },
      "password": { "title": "Alarm.com password", "type": "string", "required": true, "options": { "hidden": false }, "x-schema-form": { "type": "password" } },
      "twoFactorToken": {
        "title": "Trusted-device token (optional)",
        "type": "string",
        "description": "Only needed if you cannot use the Sign in button or the CLI. Imported into auth.json on first start.",
        "x-schema-form": { "type": "password" }
      },
      "armingModes": {
        "title": "Arming options",
        "type": "object",
        "properties": {
          "stay": { "$ref": "#/definitions/armingMode", "title": "Stay" },
          "away": { "$ref": "#/definitions/armingMode", "title": "Away" },
          "night": { "$ref": "#/definitions/armingMode", "title": "Night" }
        }
      },
      "ignoredDevices": {
        "title": "Ignored devices",
        "type": "array",
        "description": "Alarm.com device ids to hide from HomeKit, for example 12345678-3. Ids are logged at startup.",
        "items": { "type": "string", "title": "Device id" }
      },
      "pollIntervalSeconds": { "title": "Poll interval (seconds)", "type": "integer", "default": 60, "minimum": 30, "description": "Only used while live updates are unavailable." },
      "reconcileIntervalMinutes": { "title": "Full refresh interval (minutes)", "type": "integer", "default": 30, "minimum": 5 },
      "logLevel": { "title": "Log level", "type": "string", "default": "info", "oneOf": [{ "title": "Info", "enum": ["info"] }, { "title": "Debug", "enum": ["debug"] }] }
    }
  },
  "definitions": {
    "armingMode": {
      "type": "object",
      "properties": {
        "silentArming": { "title": "Silent arming", "type": "boolean", "default": true },
        "noEntryDelay": { "title": "No entry delay", "type": "boolean", "default": false },
        "forceBypass": { "title": "Force bypass open sensors", "type": "boolean", "default": false }
      }
    }
  },
  "layout": [
    "name",
    "username",
    "password",
    {
      "type": "fieldset",
      "title": "Arming options",
      "expandable": true,
      "expanded": false,
      "items": [
        { "type": "section", "title": "Stay", "items": ["armingModes.stay.silentArming", "armingModes.stay.noEntryDelay", "armingModes.stay.forceBypass"] },
        { "type": "section", "title": "Away", "items": ["armingModes.away.silentArming", "armingModes.away.noEntryDelay", "armingModes.away.forceBypass"] },
        { "type": "section", "title": "Night", "items": ["armingModes.night.silentArming", "armingModes.night.noEntryDelay", "armingModes.night.forceBypass"] }
      ]
    },
    {
      "type": "fieldset",
      "title": "Advanced",
      "expandable": true,
      "expanded": false,
      "items": ["ignoredDevices", "pollIntervalSeconds", "reconcileIntervalMinutes", "logLevel", "twoFactorToken"]
    }
  ]
}
```

- [ ] **Step 2: Validate it is well-formed JSON**

Run: `node -e "JSON.parse(require('fs').readFileSync('config.schema.json','utf8')); console.log('ok')"`
Expected: `ok`.

- [ ] **Step 3: Commit**

```bash
git add config.schema.json
git commit -m "feat: add config schema with custom UI hook"
```

---

### Task 20: Sign-in handlers shared by the Config UI and CLI

**Files:**
- Create: `src/ui/handlers.ts`
- Create: `test/ui/handlers.test.ts`

**Interfaces:**
- Produces: `interface UiDeps { storagePath: string; fetch?: FetchLike; logger?: Logger; hostname?: string; now?: () => number }`, `interface StatusResponse { signedIn: boolean; username?: string; deviceName?: string; enrolledAt?: string; updatedAt?: string; tokenFile: string }`, `interface OtpMethodInfo { method: OtpMethod; label: string; needsCode: boolean }`, `interface DeviceSummary { systemName: string; partitions: number; sensors: number }`, `type LoginResponse = { status: 'ok'; summary: DeviceSummary } | { status: 'otp'; sessionId: string; methods: OtpMethodInfo[] }`, `class UiHandlers { constructor(deps: UiDeps); status(p: { username?: string }): Promise<StatusResponse>; login(p: { username: string; password: string }): Promise<LoginResponse>; requestCode(p: { sessionId: string; method: OtpMethod }): Promise<{ sent: boolean }>; verify(p: { sessionId: string; method: OtpMethod; code: string }): Promise<{ status: 'ok'; summary: DeviceSummary }>; forget(p: { username: string }): Promise<{ removed: boolean }> }`, `SESSION_TTL_MS = 600_000`. Handlers rethrow the typed `src/api/errors.ts` errors unchanged; callers map them to messages or exit codes.

- [ ] **Step 1: Write the failing tests**

`test/ui/handlers.test.ts`:

```ts
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AuthStore } from '../../src/api/auth-store.js'
import { InvalidCredentialsError, InvalidOtpError } from '../../src/api/errors.js'
import { OtpMethod } from '../../src/api/types.js'
import { UiHandlers } from '../../src/ui/handlers.js'
import { createFakeFetch } from '../helpers/fake-fetch.js'
import { fixture } from '../helpers/fixtures.js'
import { standardRoutes } from '../helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'
let storage: string

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'adc-ui-'))
})

function enrollmentRoutes() {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/sendTwoFactorAuthenticationCodeViaSms`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } },
    {
      method: 'POST',
      path: `${BASE}/verifyTwoFactorCode`,
      reply: req => JSON.parse(req.body).code === '123456'
        ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } }
        : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } },
    },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/'] } },
  )
  return routes
}

describe('UiHandlers', () => {
  it('reports not signed in, then signed in after enrollment', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch, hostname: 'bridge' })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: false })

    const login = await h.login({ username: 'user@example.com', password: 'pw' })
    expect(login.status).toBe('otp')
    if (login.status !== 'otp') {
      return
    }
    expect(login.methods).toEqual([
      { method: OtpMethod.App, label: 'Authenticator app', needsCode: false },
      { method: OtpMethod.Sms, label: 'Text message to ***-***-1234', needsCode: true },
    ])
    await expect(h.requestCode({ sessionId: login.sessionId, method: OtpMethod.Sms })).resolves.toEqual({ sent: true })
    await expect(h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '000000' })).rejects.toBeInstanceOf(InvalidOtpError)
    const done = await h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '123456' })
    expect(done).toEqual({ status: 'ok', summary: { systemName: 'Home', partitions: 1, sensors: 5 } })

    const stored = await new AuthStore(storage).load('user@example.com')
    expect(stored).toMatchObject({ token: 'NEWTOKEN', deviceName: 'Homebridge (bridge)' })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: true, deviceName: 'Homebridge (bridge)' })
    await expect(h.verify({ sessionId: login.sessionId, method: OtpMethod.App, code: '123456' })).rejects.toThrow(/expired|unknown/i)
  })

  it('returns ok immediately when the stored token is already trusted', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'TRUSTED', deviceName: 'Homebridge (old)' })
    const fake = createFakeFetch(standardRoutes({ twoFactor: 'trusted' }))
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch })
    const res = await h.login({ username: 'user@example.com', password: 'pw' })
    expect(res).toEqual({ status: 'ok', summary: { systemName: 'Home', partitions: 1, sensors: 5 } })
    expect(fake.calls.find(c => c.method === 'POST')!.headers.get('cookie')).toContain('twoFactorAuthenticationId=TRUSTED')
  })

  it('rethrows credential errors and forgets tokens', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'T' })
    const fake = createFakeFetch(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    const h = new UiHandlers({ storagePath: storage, fetch: fake.fetch })
    await expect(h.login({ username: 'user@example.com', password: 'bad' })).rejects.toBeInstanceOf(InvalidCredentialsError)
    await expect(h.forget({ username: 'user@example.com' })).resolves.toEqual({ removed: true })
    expect(await h.status({ username: 'user@example.com' })).toMatchObject({ signedIn: false })
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/ui/handlers.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/ui/handlers.ts**

```ts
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
    return `Homebridge (${this.deps.hostname ?? osHostname()})`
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
    }
  })
}

async function summarize(client: AlarmDotComClient): Promise<DeviceSummary> {
  const snapshot = await client.getSnapshot()
  return { systemName: snapshot.system.name, partitions: snapshot.partitions.length, sensors: snapshot.sensors.length }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run test/ui && npm run lint`
Expected: PASS, lint clean.

- [ ] **Step 5: Commit**

```bash
git add src/ui/handlers.ts test/ui/handlers.test.ts
git commit -m "feat(ui): add sign-in handlers shared by the Config UI and CLI"
```

---

### Task 21: Config UI X custom page

**Files:**
- Create: `homebridge-ui/server.js`
- Create: `homebridge-ui/public/index.html`

**Interfaces:**
- Consumes: `UiHandlers` from `dist/ui/handlers.js`; `HomebridgePluginUiServer`, `RequestError` from `@homebridge/plugin-ui-utils`.
- Produces: request endpoints `/status`, `/login`, `/request-code`, `/verify`, `/forget`.

- [ ] **Step 1: Write homebridge-ui/server.js**

```js
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils'
import { UiHandlers } from '../dist/ui/handlers.js'

class AlarmDotComUiServer extends HomebridgePluginUiServer {
  constructor() {
    super()
    const handlers = new UiHandlers({ storagePath: this.homebridgeStoragePath })
    const wrap = fn => async (payload) => {
      try {
        return await fn(payload ?? {})
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new RequestError(message, { message, name: error?.name })
      }
    }
    this.onRequest('/status', wrap(p => handlers.status(p)))
    this.onRequest('/login', wrap(p => handlers.login(p)))
    this.onRequest('/request-code', wrap(p => handlers.requestCode(p)))
    this.onRequest('/verify', wrap(p => handlers.verify(p)))
    this.onRequest('/forget', wrap(p => handlers.forget(p)))
    this.ready()
  }
}

new AlarmDotComUiServer()
```

- [ ] **Step 2: Write homebridge-ui/public/index.html**

```html
<div class="card mb-3">
  <div class="card-body">
    <h5 class="card-title mb-3">Alarm.com sign-in</h5>
    <div id="status" class="mb-3 text-muted">Checking…</div>

    <form id="cred-form" class="mb-2">
      <div class="form-group">
        <label for="username">Alarm.com username</label>
        <input id="username" class="form-control" type="text" autocomplete="username" required>
      </div>
      <div class="form-group">
        <label for="password">Alarm.com password</label>
        <input id="password" class="form-control" type="password" autocomplete="current-password" required>
      </div>
      <button id="signin" class="btn btn-primary" type="submit">Sign in</button>
      <button id="forget" class="btn btn-outline-danger ml-2" type="button" hidden>Forget device</button>
    </form>

    <div id="otp-method" hidden>
      <p>Alarm.com needs a one-time code for this device. How do you want to receive it?</p>
      <div id="methods" class="mb-2"></div>
    </div>

    <form id="otp-form" hidden>
      <div class="form-group">
        <label for="code">Verification code</label>
        <input id="code" class="form-control" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" required>
      </div>
      <button class="btn btn-primary" type="submit">Verify</button>
      <button id="otp-cancel" class="btn btn-link" type="button">Cancel</button>
    </form>

    <div id="result" class="mt-3" hidden></div>
  </div>
</div>

<script>
(async () => {
  const $ = id => document.getElementById(id)
  const state = { sessionId: null, method: null }

  const configs = await homebridge.getPluginConfig()
  const config = configs[0] || { platform: 'AlarmDotCom' }
  $('username').value = config.username || ''
  $('password').value = config.password || ''

  function show(id, on) { $(id).hidden = !on }
  function fail(error) {
    homebridge.hideSpinner()
    homebridge.toast.error(error && error.message ? error.message : String(error), 'Alarm.com')
  }

  async function refreshStatus() {
    const username = $('username').value.trim()
    const status = await homebridge.request('/status', { username })
    if (status.signedIn) {
      const when = status.enrolledAt ? new Date(status.enrolledAt).toLocaleDateString() : ''
      $('status').innerHTML = `<span class="text-success">Signed in</span> as <strong>${username}</strong> · trusted device "${status.deviceName}"${when ? ' · enrolled ' + when : ''}`
      $('signin').textContent = 'Test connection'
      show('forget', true)
    } else {
      $('status').textContent = 'Not signed in. Enter your credentials and click Sign in. You will be asked for a one-time code exactly once.'
      $('signin').textContent = 'Sign in'
      show('forget', false)
    }
  }

  async function saveCredentials() {
    config.username = $('username').value.trim()
    config.password = $('password').value
    await homebridge.updatePluginConfig([config])
    await homebridge.savePluginConfig()
  }

  function finish(summary) {
    homebridge.hideSpinner()
    show('otp-method', false)
    show('otp-form', false)
    show('cred-form', true)
    $('result').innerHTML = `Connected to <strong>${summary.systemName}</strong>: ${summary.partitions} partition(s), ${summary.sensors} sensor(s). Restart Homebridge to load them.`
    show('result', true)
    homebridge.toast.success('Signed in to Alarm.com', 'Alarm.com')
    refreshStatus().catch(fail)
  }

  function renderMethods(methods) {
    const host = $('methods')
    host.innerHTML = ''
    for (const m of methods) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'btn btn-outline-primary mr-2 mb-2'
      btn.textContent = m.label
      btn.onclick = () => chooseMethod(m).catch(fail)
      host.appendChild(btn)
    }
    show('cred-form', false)
    show('otp-method', true)
  }

  async function chooseMethod(m) {
    state.method = m.method
    if (m.needsCode) {
      homebridge.showSpinner()
      await homebridge.request('/request-code', { sessionId: state.sessionId, method: m.method })
      homebridge.hideSpinner()
      homebridge.toast.info('Code sent', 'Alarm.com')
    }
    show('otp-method', false)
    show('otp-form', true)
    $('code').value = ''
    $('code').focus()
  }

  $('cred-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    try {
      homebridge.showSpinner()
      show('result', false)
      const res = await homebridge.request('/login', { username: $('username').value.trim(), password: $('password').value })
      await saveCredentials()
      if (res.status === 'ok') {
        finish(res.summary)
        return
      }
      state.sessionId = res.sessionId
      homebridge.hideSpinner()
      if (res.methods.length === 1) {
        await chooseMethod(res.methods[0])
      } else {
        renderMethods(res.methods)
      }
    } catch (error) {
      fail(error)
    }
  })

  $('otp-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    try {
      homebridge.showSpinner()
      const res = await homebridge.request('/verify', { sessionId: state.sessionId, method: state.method, code: $('code').value })
      finish(res.summary)
    } catch (error) {
      fail(error)
      $('code').select()
    }
  })

  $('otp-cancel').addEventListener('click', () => {
    show('otp-method', false)
    show('otp-form', false)
    show('cred-form', true)
  })

  $('forget').addEventListener('click', async () => {
    try {
      homebridge.showSpinner()
      await homebridge.request('/forget', { username: $('username').value.trim() })
      homebridge.hideSpinner()
      homebridge.toast.success('Trusted device forgotten. Sign in again to re-enrol.', 'Alarm.com')
      await refreshStatus()
    } catch (error) {
      fail(error)
    }
  })

  homebridge.showSchemaForm()
  await refreshStatus().catch(fail)
})()
</script>
```

- [ ] **Step 3: Lint the new directory and verify the UI loads**

Edit `package.json` so the lint scripts include the UI directory:

```json
"lint": "eslint src test homebridge-ui --max-warnings=0",
"lint:fix": "eslint src test homebridge-ui --fix",
```

Run: `npm run build && npm run lint`
Expected: lint clean (`homebridge-ui/server.js` is linted; the HTML is not). Then smoke-test manually:

```bash
npm link
# in your Homebridge install directory:
npm link homebridge-alarm-dot-com
```

Restart Homebridge, open Plugins, find "Alarm.com", click Settings. Expected: the status card renders "Not signed in", the schema form renders beneath it. With real credentials and an authenticator app: click Sign in, enter the TOTP code, see "Connected to <system>: 1 partition(s), N sensor(s)". Check `~/.homebridge/homebridge-alarm-dot-com/auth.json` exists with mode `-rw-------`. Restart Homebridge: no code prompt, accessories appear in the Home app.

- [ ] **Step 4: Commit**

```bash
git add package.json homebridge-ui/server.js homebridge-ui/public/index.html
git commit -m "feat(ui): add Config UI X sign-in wizard"
```

---

### Task 22: CLI enrollment

**Files:**
- Create: `src/cli.ts`
- Create: `test/cli.test.ts`

**Interfaces:**
- Produces: `interface CliIo { prompt: (question: string) => Promise<string>; promptHidden: (question: string) => Promise<string>; out: (line: string) => void; err: (line: string) => void }`, `interface CliDeps { io: CliIo; fetch?: FetchLike; hostname?: string; defaultStoragePath: string }`, `runCli(argv: string[], deps: CliDeps): Promise<number>`, `EXIT = { OK: 0, CREDENTIALS: 1, MFA_SETUP: 2, INVALID_CODE: 3, NETWORK: 4, USAGE: 64 }`.
- Consumes: `UiHandlers` from `./ui/handlers.js`.

- [ ] **Step 1: Write the failing tests**

`test/cli.test.ts`:

```ts
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AuthStore } from '../src/api/auth-store.js'
import { EXIT, runCli } from '../src/cli.js'
import { createFakeFetch } from './helpers/fake-fetch.js'
import { fixture } from './helpers/fixtures.js'
import { standardRoutes } from './helpers/routes.js'

const BASE = '/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/15672471'
let storage: string

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'adc-cli-'))
})

function scriptedIo(answers: Record<string, string>) {
  const out: string[] = []
  const err: string[] = []
  const pick = (question: string) => {
    const key = Object.keys(answers).find(k => question.toLowerCase().includes(k))
    if (!key) {
      throw new Error(`no scripted answer for prompt: ${question}`)
    }
    return answers[key]
  }
  return {
    io: { prompt: async (q: string) => pick(q), promptHidden: async (q: string) => pick(q), out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    out,
    err,
  }
}

function enrollmentRoutes() {
  const routes = standardRoutes({ twoFactor: 'untrusted' })
  routes.push(
    { method: 'POST', path: `${BASE}/verifyTwoFactorCode`, reply: req => JSON.parse(req.body).code === '123456' ? { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' } } : { status: 422, json: fixture('otp-invalid.json'), headers: { 'content-type': 'application/json' } } },
    { method: 'POST', path: `${BASE}/trustTwoFactorDevice`, reply: { json: fixture('otp-ok.json'), headers: { 'content-type': 'application/json' }, setCookie: ['twoFactorAuthenticationId=NEWTOKEN; path=/'] } },
  )
  return routes
}

describe('cli', () => {
  it('prints usage for unknown commands', async () => {
    const { io, err } = scriptedIo({})
    expect(await runCli(['bogus'], { io, defaultStoragePath: storage })).toBe(EXIT.USAGE)
    expect(err.join('\n')).toMatch(/usage/i)
  })

  it('enrols with an authenticator app and writes auth.json', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const { io, out } = scriptedIo({ password: 'pw', code: '123456' })
    const code = await runCli(['login', '--username', 'user@example.com', '--method', 'app', '--storage-path', storage], { io, fetch: fake.fetch, hostname: 'bridge' })
    expect(code).toBe(EXIT.OK)
    expect(out.join('\n')).toMatch(/Home.*1 partition.*5 sensor/s)
    expect(await new AuthStore(storage).load('user@example.com')).toMatchObject({ token: 'NEWTOKEN', deviceName: 'Homebridge (bridge)' })
  })

  it('prompts for username, password, and method when not given', async () => {
    const fake = createFakeFetch(enrollmentRoutes())
    const { io } = scriptedIo({ username: 'user@example.com', password: 'pw', 'choose': '1', 'code': '123456' })
    expect(await runCli(['login', '--storage-path', storage], { io, fetch: fake.fetch })).toBe(EXIT.OK)
  })

  it('maps errors to exit codes', async () => {
    const bad = createFakeFetch(standardRoutes({ loginRedirect: '/web/Default.aspx?m=login_fail' }))
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: bad.fetch })).toBe(EXIT.CREDENTIALS)

    const setup = createFakeFetch(standardRoutes({ twoFactor: 'setup' }))
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: setup.fetch })).toBe(EXIT.MFA_SETUP)

    const wrongCode = createFakeFetch(enrollmentRoutes())
    expect(await runCli(['login', '--username', 'u', '--method', 'app', '--storage-path', storage], { ...scriptedIo({ password: 'x', code: '000000' }), fetch: wrongCode.fetch })).toBe(EXIT.INVALID_CODE)

    const offline = createFakeFetch([])
    expect(await runCli(['login', '--username', 'u', '--storage-path', storage], { ...scriptedIo({ password: 'x' }), fetch: offline.fetch })).toBe(EXIT.NETWORK)
  })

  it('logout removes the stored token', async () => {
    await new AuthStore(storage).save('user@example.com', { token: 'T' })
    const { io, out } = scriptedIo({})
    expect(await runCli(['logout', '--username', 'user@example.com', '--storage-path', storage], { io, defaultStoragePath: storage })).toBe(EXIT.OK)
    expect(out.join('\n')).toMatch(/removed/i)
    expect(await new AuthStore(storage).load('user@example.com')).toBeUndefined()
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/cli.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Write src/cli.ts**

```ts
#!/usr/bin/env node
import type { FetchLike } from './api/http.js'
import type { OtpMethodInfo } from './ui/handlers.js'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { describeError } from './api/client.js'
import { AccountLockedError, InvalidCredentialsError, InvalidOtpError, MfaSetupRequiredError } from './api/errors.js'
import { OtpMethod } from './api/types.js'
import { PLUGIN_NAME, PLUGIN_VERSION } from './settings.js'
import { UiHandlers } from './ui/handlers.js'

export interface CliIo {
  prompt: (question: string) => Promise<string>
  promptHidden: (question: string) => Promise<string>
  out: (line: string) => void
  err: (line: string) => void
}

export interface CliDeps {
  io: CliIo
  fetch?: FetchLike
  hostname?: string
  defaultStoragePath?: string
}

export const EXIT = {
  OK: 0,
  CREDENTIALS: 1,
  MFA_SETUP: 2,
  INVALID_CODE: 3,
  NETWORK: 4,
  USAGE: 64,
} as const

const USAGE = `Usage:
  ${PLUGIN_NAME} login  [--username <u>] [--method app|sms|email] [--storage-path <dir>]
  ${PLUGIN_NAME} logout [--username <u>] [--storage-path <dir>]

Enrols this machine as a trusted Alarm.com device so Homebridge never needs a code again.
The token is written to <storage-path>/homebridge-alarm-dot-com/auth.json.
Default storage path: $HOMEBRIDGE_STORAGE_PATH or ~/.homebridge`

const METHOD_NAMES: Record<string, OtpMethod> = { app: OtpMethod.App, sms: OtpMethod.Sms, email: OtpMethod.Email }

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const { io } = deps
  const options = {
    'username': { type: 'string' as const },
    'method': { type: 'string' as const },
    'storage-path': { type: 'string' as const },
    'help': { type: 'boolean' as const, short: 'h' },
    'version': { type: 'boolean' as const, short: 'v' },
  }
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options }>>
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true })
  } catch (error) {
    io.err(describeError(error))
    io.err(USAGE)
    return EXIT.USAGE
  }
  if (parsed.values.version) {
    io.out(PLUGIN_VERSION)
    return EXIT.OK
  }
  const command = parsed.positionals[0]
  if (parsed.values.help || (command !== 'login' && command !== 'logout')) {
    io.err(USAGE)
    return command === undefined || parsed.values.help ? EXIT.OK : EXIT.USAGE
  }

  const storagePath = parsed.values['storage-path'] ?? deps.defaultStoragePath ?? process.env.HOMEBRIDGE_STORAGE_PATH ?? join(homedir(), '.homebridge')
  const handlers = new UiHandlers({ storagePath, fetch: deps.fetch, hostname: deps.hostname })
  const username = parsed.values.username?.trim() || await io.prompt('Alarm.com username: ')

  if (command === 'logout') {
    const { removed } = await handlers.forget({ username })
    io.out(removed ? `Removed the trusted-device token for ${username}.` : `No token was stored for ${username}.`)
    return EXIT.OK
  }

  try {
    const password = await io.promptHidden('Alarm.com password: ')
    const login = await handlers.login({ username, password })
    if (login.status === 'ok') {
      io.out(`Already trusted. Connected to ${login.summary.systemName}: ${login.summary.partitions} partition(s), ${login.summary.sensors} sensor(s).`)
      return EXIT.OK
    }

    const chosen = await chooseMethod(login.methods, parsed.values.method, io)
    if (chosen.needsCode) {
      await handlers.requestCode({ sessionId: login.sessionId, method: chosen.method })
      io.out(`Code sent (${chosen.label}).`)
    }
    const code = (await io.prompt('Verification code: ')).trim()
    const done = await handlers.verify({ sessionId: login.sessionId, method: chosen.method, code })
    io.out(`Enrolled "${handlers.deviceName}". Connected to ${done.summary.systemName}: ${done.summary.partitions} partition(s), ${done.summary.sensors} sensor(s).`)
    io.out(`Token saved to ${join(storagePath, 'homebridge-alarm-dot-com', 'auth.json')}. Restart Homebridge.`)
    return EXIT.OK
  } catch (error) {
    io.err(describeError(error))
    if (error instanceof InvalidCredentialsError || error instanceof AccountLockedError) {
      return EXIT.CREDENTIALS
    }
    if (error instanceof MfaSetupRequiredError) {
      io.err('Enable two-factor authentication at https://www.alarm.com, then run this command again.')
      return EXIT.MFA_SETUP
    }
    if (error instanceof InvalidOtpError) {
      return EXIT.INVALID_CODE
    }
    return EXIT.NETWORK
  }
}

async function chooseMethod(methods: OtpMethodInfo[], requested: string | undefined, io: CliIo): Promise<OtpMethodInfo> {
  if (requested) {
    const wanted = METHOD_NAMES[requested.toLowerCase()]
    const match = methods.find(m => m.method === wanted)
    if (match) {
      return match
    }
    io.err(`Method "${requested}" is not enabled on this account; choose one of the options below.`)
  }
  if (methods.length === 1) {
    return methods[0]
  }
  methods.forEach((m, i) => io.out(`  ${i + 1}. ${m.label}`))
  for (;;) {
    const answer = (await io.prompt(`Choose a method [1-${methods.length}]: `)).trim()
    const index = Number.parseInt(answer, 10) - 1
    if (methods[index]) {
      return methods[index]
    }
  }
}

function terminalIo(): CliIo {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return {
    prompt: q => rl.question(q),
    promptHidden: async (q) => {
      process.stdout.write(q)
      const muted = createInterface({ input: process.stdin, output: undefined, terminal: true })
      const answer = await muted.question('')
      muted.close()
      process.stdout.write('\n')
      return answer
    },
    out: line => process.stdout.write(`${line}\n`),
    err: line => process.stderr.write(`${line}\n`),
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  runCli(process.argv.slice(2), { io: terminalIo() })
    .then(code => process.exit(code))
    .catch((error) => {
      process.stderr.write(`${describeError(error)}\n`)
      process.exit(EXIT.NETWORK)
    })
}
```

If TypeScript rejects the `parseArgs` generic in the `let parsed` declaration, replace that line with `let parsed: { values: Record<string, string | boolean | undefined>, positionals: string[] }` and cast the `parseArgs` result.

- [ ] **Step 4: Run tests, lint, build, and a real smoke test**

Run: `npx vitest run test/cli.test.ts && npm run lint && npm run build && node dist/cli.js --help`
Expected: tests PASS, lint clean, usage text printed with exit code 0. Then against your real account:

```bash
node dist/cli.js login --username you@example.com --method app --storage-path /tmp/adc-smoke
```

Expected: password prompt (no echo), code prompt, then `Enrolled "Homebridge (<host>)". Connected to <system>: 1 partition(s), N sensor(s).` and `/tmp/adc-smoke/homebridge-alarm-dot-com/auth.json` with mode `-rw-------`. Run it a second time: `Already trusted.` with no code prompt. Use `trash /tmp/adc-smoke` afterwards.

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts test/cli.test.ts
git commit -m "feat(cli): add login and logout commands for headless enrollment"
```

---

### Task 23: README, CHANGELOG, and release verification

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Create: `WORKLOG.md` (untracked; never committed)
- Create: `.github/workflows/ci.yml`

- [ ] **Step 1: Write README.md**

```markdown
# homebridge-alarm-dot-com

Homebridge plugin for [Alarm.com](https://www.alarm.com) security systems with real two-factor authentication support.

- Sign in once from the Homebridge UI (or a CLI). Enter your one-time code once; the plugin enrols itself as a trusted device and never asks again.
- One long-lived session. No re-login every few minutes, no login-notification spam, no soft bans.
- Live updates over Alarm.com's WebSocket, with a slow safety-net refresh.
- Partitions appear as HomeKit Security Systems (Stay, Away, Night, Off). Contact, motion, glass-break, smoke, CO, and water sensors appear as the matching HomeKit sensors with battery, fault, tamper, and bypass status.

## Requirements

- Homebridge 1.8 or 2.x on Node 22 or 24.
- An Alarm.com login with two-factor authentication enabled (authenticator app, SMS, or email). Alarm.com forces this for most dealers; the plugin tells you if your account still needs it.

## Install

Search for `homebridge-alarm-dot-com` in the Homebridge UI, or:

```bash
npm install -g homebridge-alarm-dot-com
```

## Sign in

1. Open the plugin settings in the Homebridge UI.
2. Enter your Alarm.com username and password and click **Sign in**.
3. Pick how to receive the code if you have more than one method, type the code, done.
4. Restart Homebridge.

The trusted-device token is stored in `<homebridge storage>/homebridge-alarm-dot-com/auth.json` with owner-only permissions. Your password stays in `config.json` like any other plugin; Alarm.com needs it to open a new session after a restart.

### Headless install (HOOBS, Docker, no UI)

```bash
npx homebridge-alarm-dot-com login --username you@example.com
```

Add `--storage-path /path/to/homebridge/storage` if your storage directory is not `~/.homebridge`. `npx homebridge-alarm-dot-com logout` removes the token.

If you cannot run either, put an existing `twoFactorAuthenticationId` cookie value in the **Trusted-device token** field under Advanced; it is imported into `auth.json` on the next start.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `username`, `password` | required | Your Alarm.com login |
| `armingModes.stay/away/night.silentArming` | `true` | Arm without the panel beeping |
| `armingModes.*.noEntryDelay` | `false` | |
| `armingModes.*.forceBypass` | `false` | Bypass open sensors when arming |
| `ignoredDevices` | `[]` | Alarm.com ids such as `12345678-3`; ids are logged at startup |
| `pollIntervalSeconds` | `60` | Only used while live updates are down (minimum 30) |
| `reconcileIntervalMinutes` | `30` | Full refresh interval (minimum 5) |
| `logLevel` | `info` | `debug` logs every request with secrets redacted |

Options a panel does not support for a given mode are dropped automatically instead of failing the command.

## HomeKit mapping

| Alarm.com | HomeKit |
|---|---|
| Partition | Security System (Night only offered when the panel supports it) |
| Contact, shock, glass break | Contact Sensor |
| Motion | Motion Sensor |
| Smoke | Smoke Sensor |
| Carbon monoxide | Carbon Monoxide Sensor |
| Water | Leak Sensor |
| Panic buttons, sirens, key fobs, phones, image sensors | skipped |

## Troubleshooting

| Log message | What to do |
|---|---|
| `rejected the username or password` | Fix the credentials in the plugin settings and restart |
| `needs a one-time verification code` | Open the plugin settings and click Sign in (or run the CLI) |
| `requires two-factor authentication` | Enable 2FA on alarm.com, then sign in again |
| `locked this account` | Wait, then restart Homebridge; do not keep retrying |
| `falling back to polling` | Live updates are down; the plugin polls until they recover |

Set `logLevel` to `debug` for per-request logging. Cookies, tokens, passwords, and codes are never logged.

## Development

```bash
npm install
npm test
npm run lint
npm run build
```

Clean-room implementation. Protocol notes live in `docs/superpowers/specs/`.

## License

MIT
```

- [ ] **Step 2: Write CHANGELOG.md**

```markdown
# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.0] - 2026-08-31

### Added

- Alarm.com login with two-factor enrollment (authenticator app, SMS, email) from the Homebridge UI or `npx homebridge-alarm-dot-com login`.
- Trusted-device token persistence with automatic rotation handling.
- Single long-lived session with keep-alive and context reload; re-login only on 401/403.
- WebSocket live updates with reconnect backoff and polling fallback.
- Security System accessory per partition with Stay, Away, Night, and Off; alarm-triggered state; per-mode arming options with silent arming on by default.
- Contact, motion, glass-break, smoke, carbon monoxide, and leak sensor accessories with battery, fault, tamper, and bypass status.
```

- [ ] **Step 3: Write .github/workflows/ci.yml**

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [22, 24]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: ${{ matrix.node }}
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npm run build
      - run: npm test
```

- [ ] **Step 4: Full verification**

Run:

```bash
npm run lint && npm run build && npm test && npm pack --dry-run
```

Expected: lint clean, build clean, every test file passes, and `npm pack --dry-run` lists `dist/`, `homebridge-ui/`, `config.schema.json`, `README.md`, `CHANGELOG.md`, `LICENSE` and nothing from `test/`, `docs/`, or `WORKLOG.md`.

- [ ] **Step 5: Manual end-to-end checklist (real account, authenticator app)**

Record each result in `WORKLOG.md` (untracked):

1. Fresh Homebridge with the plugin linked (`npm link`), no `auth.json`: UI wizard sign-in prompts for the TOTP code once, shows the device summary, `auth.json` exists with mode 0600.
2. Restart Homebridge: no code prompt, log shows `Signed in to Alarm.com`, `Alarm.com live updates connected`, `Added N accessories`.
3. Home app: partition shows Off; sensors show correct open/closed state.
4. Arm Stay from the Home app: panel arms silently (silent arming default); Home app shows Stay within 30 s without a manual refresh.
5. Arm Away, Arm Night (if offered), Disarm: same.
6. Open a contact sensor: Home app updates within a few seconds (WebSocket path).
7. Leave running for 20 minutes: log shows no re-login; `KeepAlive` and `reloadContext` visible at `debug` level; websocket reconnects after each context reload without a full re-login.
8. Disconnect the network for 2 minutes, reconnect: `live updates reconnected`, a full refresh runs, state is correct.
9. `npx homebridge-alarm-dot-com login` against a scratch `--storage-path`: enrols with a code; second run says `Already trusted`.
10. Click **Forget device** in the UI, restart: log shows the one-time-code remedy message and accessories stay registered with a fault flag; sign in again restores them.

- [ ] **Step 6: Commit**

```bash
git add README.md CHANGELOG.md .github/workflows/ci.yml
git commit -m "docs: add README, changelog, and CI workflow"
git status --porcelain   # must show only WORKLOG.md (untracked, ignored globally) or nothing
```

Do not publish to npm from this plan; publishing is a separate, explicitly requested step and requires a clean, pushed worktree.
