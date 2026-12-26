# homebridge-alarm-dot-com design

Date: 2026-08-31
Status: approved for implementation planning

## Goal

A clean-room Homebridge plugin for Alarm.com that exposes security partitions and sensors to HomeKit, with first-class multi-factor authentication. The user enters an MFA code exactly once (in the Homebridge Config UI or a CLI); after that the plugin holds a trusted-device token, keeps a single session alive, and receives state over Alarm.com's WebSocket.

Non-goals for v1: locks, garage doors, lights, thermostats, cameras, scenes. The client layer is designed so these can be added later without touching auth or session code.

## Why not the existing plugins

`homebridge-node-alarm-dot-com` has no OTP flow. Users copy the `twoFactorAuthenticationId` cookie out of browser DevTools into config. It re-logs in every ~5 minutes, which spams login-notification emails and has produced IP soft bans, and it cannot recover when Alarm.com rotates the trusted-device token (a multi-day 403 outage in June 2026). `homebridge-alarmdotcom-next` does the OTP flow correctly but only via a CLI, polls only, uses a naive cookie jar, and has no users.

This plugin is a clean-room implementation: no code is copied from either project. The Alarm.com wire protocol described below was documented from public behaviour (primarily the `pyalarmdotcomajax` Python client used by Home Assistant).

## Architecture

Single npm package, strictly layered. `src/api/` has no Homebridge imports and is consumed by three callers: the platform, the Config UI server, and the CLI.

```
src/
  index.ts                 registerPlatform only
  api/
    http.ts                fetch wrapper: cookie jar, afg -> AjaxRequestUniqueKey header, JSON:API error mapping
    client.ts              AlarmDotComClient: login, MFA enrollment, session upkeep, device fetch, arm/disarm
    websocket.ts           event stream with token refresh and backoff reconnect
    auth-store.ts          trusted-device token file (read/write, mode 0600)
    types.ts               JSON:API resource types, state enums
    errors.ts              typed error classes
  platform/
    platform.ts            dynamic platform: discovery, accessory cache, event routing
    partition.ts           SecuritySystem accessory
    sensor.ts              Contact/Motion/Smoke/CO/Leak accessories
    mapping.ts             pure functions: Alarm.com state -> HAP values
  cli.ts                   `npx homebridge-alarm-dot-com login`
homebridge-ui/
  server.js                HomebridgePluginUiServer, drives AlarmDotComClient
  public/index.html        sign-in wizard
config.schema.json
test/fixtures/*.json       recorded Alarm.com responses
```

Runtime dependencies: `tough-cookie` (RFC-compliant cookie jar) and `@homebridge/plugin-ui-utils`. Native `fetch` and `WebSocket` from Node 22+. No `axios`, `node-fetch`, or `ws`.

Engines: Node ^22 || ^24, Homebridge ^1.8 || ^2.0. TypeScript, ESM, Vitest.

## Alarm.com protocol

Base: `https://www.alarm.com`. API: `/web/api/`. Responses are JSON:API (`data`, `included`, `meta`). Resource ids are `"<unitId>-<deviceId>"`.

Headers on every `/web/api` request:
- `Accept: application/vnd.api+json` (JSON:API endpoints) or `application/json` (websocket token, OTP endpoints, keep-alive)
- `AjaxRequestUniqueKey: <afg cookie value>`; the `afg` cookie is refreshed from every response and the header always reflects the latest value
- `Referer: https://www.alarm.com/web/system/home`
- `User-Agent: homebridge-alarm-dot-com/<version>`
- cookies from the jar, including `twoFactorAuthenticationId` when known

### Login

1. `GET /login`. Parse hidden inputs by id: `__VIEWSTATE`, `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION`, `__PREVIOUSPAGE`.
2. `POST /web/Default.aspx`, form-urlencoded: the four fields above, `__EVENTTARGET`, `__EVENTARGUMENT`, `__VIEWSTATEENCRYPTED` (empty), `IsFromNewSite=1`, `ctl00$ContentPlaceHolder1$loginform$txtUserName`, `txtPassword`. Send the stored `twoFactorAuthenticationId` cookie if present. Follow redirects manually. Final URL containing `m=login_fail` -> `InvalidCredentials`; `m=LockedOut` -> `AccountLocked`. Neither is ever retried automatically.
3. `GET /web/api/identities`. Read `data[0].id` (identity id), `relationships.selectedSystem.data.id` (system id), `attributes.applicationSessionProperties.{keepAliveUrl, inactivityWarningTimeoutMs, logoutTimeoutMs}`. Tolerate missing optional attributes; Alarm.com has removed fields before.
4. `GET /web/api/engines/twoFactorAuthentication/twoFactorAuthentications/{identityId}`.
   - `attributes.showSuggestedSetup === true` -> `MfaSetupRequired` (user must enable 2FA on alarm.com; this is the root cause of the old plugin's "No afg cookie").
   - `enabledTwoFactorTypes` bitmask: app=1, sms=2, email=4. Zero or `isCurrentDeviceTrusted === true` -> login complete.
   - Otherwise -> `OtpRequired { methods, maskedEmail, maskedPhone }`.

### MFA enrollment

Same base path as step 4 above, all `Accept: application/json`:
- `POST .../sendTwoFactorAuthenticationCodeViaSms` or `.../sendTwoFactorAuthenticationCodeViaEmail`, no body. Not needed for app (TOTP).
- `POST .../verifyTwoFactorCode` body `{ "code": "123456", "typeOf2FA": 1|2|4 }`. HTTP 422 -> `InvalidOtp`.
- `POST .../trustTwoFactorDevice` body `{ "deviceName": "Homebridge (<hostname>)" }`. The response sets the `twoFactorAuthenticationId` cookie; that value is the persistent trusted-device token.

### Session upkeep

One login per process lifetime under normal conditions.
- `GET /web/KeepAlive.aspx?timestamp=<unix seconds>` every 60 s. HTTP 403 means the session is gone.
- `POST /web/api/identities/{identityId}/reloadContext` body `{"included":[],"meta":{"transformer_version":"1.1"}}` every `inactivityWarningTimeoutMs` (default 13 min, from the identities response). Refresh the WebSocket token after each reload.
- Re-login is triggered only by a 401 or 403 response (or a 403 keep-alive), performed once, with the failing request retried once. Concurrent callers await one shared in-flight login promise.
- Transport failures during login back off 30 s, 1 min, 2 min, 5 min, 10 min (cap), with jitter.
- If any response sets a new `twoFactorAuthenticationId`, persist it immediately (server-side rotation).
- Error code mapping from `errors[].code` (may arrive with HTTP 200): 401/403 session, 406/423 `NotAuthorized` (skip that device class, do not retry), 409 `OtpRequired` (token missing or rejected), 422 `ValidationError`, 429 `RateLimited`, 5xx `AlarmDotComError`.

### Discovery

- `GET /web/api/systems/systems/{systemId}`: `attributes.description` (system name), `relationships.{partitions,sensors,waterSensors}.data[].id`.
- `GET /web/api/devices/partitions?ids[]=...`, `/devices/sensors?ids[]=...`, `/devices/waterSensors?ids[]=...`, at most 50 ids per request. Only fetch a collection when the system lists at least one id of that type (empty collections can return 423).

Partition attributes used: `description`, `state`, `desiredState`, `extendedArmingOptions.{ArmedStay,ArmedAway,ArmedNight}` (arrays of option codes), `hideForceBypass`, `needsClearIssuesPrompt`, `hasActiveAlarm`, `isMalfunctioning`.
Sensor attributes used: `description`, `deviceType`, `state`, `isBypassed`, `isMalfunctioning`, `lowBattery`, `criticalBattery`, `batteryLevelNull`.

### Commands

- `POST /web/api/devices/partitions/{id}/armStay | armAway | disarm` with body `{ statePollOnly: false, forceBypass, noEntryDelay, silentArming, nightArming, selectiveBypass: false, forceArm: false }`. Night is `armStay` with `nightArming: true`. Disarm sends all flags false.
- Option codes in `extendedArmingOptions`: 0 BypassSensors (`forceBypass`), 1 NoEntryDelay, 2 SilentArming, 3 NightArming, 4 SelectivelyBypass, 5 ForceArm. Before sending, drop any requested flag whose code is absent from the target mode's list and log at debug. `forceBypass` is always permitted when `hideForceBypass` is true.
- A 422 on an arm request that included `forceBypass: true` is retried once with `forceBypass: false` (Alarm.com's "nothing to bypass" response).

### Enums

Partition state: 0 Unknown, 1 Disarmed, 2 ArmedStay, 3 ArmedAway, 4 ArmedNight, 5 Hidden.
Sensor state: 0 Unknown, 1 Closed, 2 Open, 3 Idle, 4 Active, 5 Dry, 6 Wet, 7 Full, 8 Low, 9 OpenedClosed, 10 Issue, 11 Ok.
Sensor deviceType: 1 Contact, 2 Motion, 5 Smoke, 6 CO, 8 Heat or Freeze (sources disagree), 9 PanicButton, 10 FixedPanic, 14 Siren, 19 GlassBreak, 52 ContactShock, 68 PanelImageSensor, 69 MobilePhone, 83 PanelGlassBreak, 89 PanelMotion.

### WebSocket

- `GET /web/api/websockets/token` -> `{ value, metaData.endpoint }`. Connect to `<endpoint>/?auth=<value>`.
- Frames are JSON with PascalCase keys. Device key is `"<UnitId>-<DeviceId>"`.
- Event frame: `{ EventDateUtc, UnitId, DeviceId, EventType, EventValue, QstringForExtraData, DeviceType }`.
- Handled `EventType` values: partitions 8 Disarmed, 9 ArmedStay, 10 ArmedAway, 113 ArmedNight, 1 Alarm, 62 PendingAlarm, 238 AlarmCancelled; sensors 0 Closed, 15 Opened, 100 OpenedClosed, 13 Bypassed, 35 EndOfBypass, 7 Tamper. Water sensors have no confirmed event codes; any frame for a water sensor triggers the single-device REST fetch below.
- An event for an unknown device schedules a full refresh after 30 s. An event with no usable state schedules a single-device REST fetch debounced by 2 s.
- Status frames (`NewState` instead of `EventType`) are ignored.
- While at least one contact is open (by event or REST), one shared check reads all contacts in one batched GET (50 IDs per request) after 30 s, then with doubling pauses up to 30 min. A newly opened contact brings the next check forward to at most 30 s; a repeated open event changes nothing. After any failed check, including 401, 429 and 5xx, no check runs for 5 min, doubling to 30 min. Checks never sign in and are paused while polling.
- A REST read that starts less than 20 s after a live event of the same contact cannot reverse that event; the next check decides. Reads apply in the order in which they started. When a read and not a live event closes a contact, the check goes on until a read at least 60 s later confirms it. Unknown, OpenedClosed and Issue do not close an open contact.
- Reconnect backoff 5 s doubling to 5 min with jitter. Close code 1008 means the token was rejected: fetch a new token first. A 401/403 on the token request goes through the normal re-login path. After every reconnect do a full REST reconcile.
- After 5 consecutive socket failures, fall back to REST polling at `pollIntervalSeconds` and retry the socket every 5 min.
- Independent of socket health, a full REST reconcile runs every `reconcileIntervalMinutes`.

## HomeKit mapping

Each Alarm.com device is its own accessory. UUID = `hap.uuid.generate("alarm-dot-com:" + deviceId)`. Accessories are restored from cache on startup, updated on discovery, and unregistered when the device disappears from Alarm.com or is listed in `ignoredDevices`. If a sensor's service type changes (deviceType edited on the panel) the accessory is unregistered and recreated.

### Partition -> SecuritySystem

| Alarm.com | HomeKit SecuritySystemCurrentState |
|---|---|
| `hasActiveAlarm` true | ALARM_TRIGGERED (takes precedence) |
| 1 Disarmed | DISARMED |
| 2 ArmedStay | STAY_ARM |
| 3 ArmedAway | AWAY_ARM |
| 4 ArmedNight | NIGHT_ARM |
| 0 Unknown / 5 Hidden | keep last value, StatusFault true |

`SecuritySystemTargetState.validValues` includes NIGHT_ARM only when `extendedArmingOptions.ArmedNight` contains 3. On a target write the plugin sends the command, sets target optimistically, and lets the WebSocket event or the next reconcile settle current state (arming takes 20-30 s on the panel). `StatusFault` mirrors `needsClearIssuesPrompt || isMalfunctioning`. Accessory information: manufacturer "Alarm.com", model "Security Panel", serial = device id.

### Sensor -> service by deviceType

| deviceType | Service | Mapping |
|---|---|---|
| 1, 52 | ContactSensor | state 2 Open -> CONTACT_NOT_DETECTED; 1 Closed -> CONTACT_DETECTED |
| 2, 89 | MotionSensor | state 4 Active -> MotionDetected true; 3 Idle -> false |
| 5 | SmokeSensor | state 2 -> SMOKE_DETECTED |
| 6 | CarbonMonoxideSensor | state 2 -> CO_LEVELS_ABNORMAL |
| 19, 83 | ContactSensor | state 2 -> CONTACT_NOT_DETECTED (HAP has no glass-break service) |
| water-sensor | LeakSensor | state 6 Wet -> LEAK_DETECTED |
| 9, 10, 14, 68, 69 | skipped | logged once at info |
| 8 | by state family (below) | sources disagree on whether 8 is heat or freeze; do not assume smoke |
| other | by state family: 1/2 Contact, 3/4 Motion, 5/6 Leak; else skipped with a warning naming the deviceType |

Every sensor service carries `StatusLowBattery` (`lowBattery || criticalBattery`), `StatusFault` (`isMalfunctioning`), `StatusTampered` (set by event 7, cleared on the next state event or reconcile), and `StatusActive` (false while `isBypassed`). `BatteryService` is added when `batteryLevelNull` is a number.

## Configuration

`config.schema.json`, platform name `AlarmDotCom`, `singular: true`.

| Field | Type | Default | Notes |
|---|---|---|---|
| `name` | string | "Alarm.com" | |
| `username` | string | required | |
| `password` | string (password) | required | needed for re-login after session loss |
| `twoFactorToken` | string (password) | | optional seed for `auth.json`; the wizard normally manages this |
| `armingModes.stay.noEntryDelay` | bool | false | |
| `armingModes.stay.silentArming` | bool | true | |
| `armingModes.stay.forceBypass` | bool | false | |
| `armingModes.away.*` | same | silentArming true, others false | |
| `armingModes.night.*` | same | silentArming true, others false; `nightArming` is always sent | |
| `ignoredDevices` | string[] | [] | Alarm.com ids such as `12345678-3` |
| `pollIntervalSeconds` | int | 60 | min 30; only used when the socket is down |
| `reconcileIntervalMinutes` | int | 30 | min 5 |
| `logLevel` | "info" \| "debug" | "info" | debug logs every HTTP call with cookies and tokens redacted |

`silentArming` defaults to true for every mode because that is the common preference; the per-mode validation against `extendedArmingOptions` means a panel that does not support silent arming for a mode simply arms audibly instead of failing.

## Trusted-device token storage

Path: `<homebridgeStoragePath>/homebridge-alarm-dot-com/auth.json`, created with mode 0600.

```json
{
  "version": 1,
  "accounts": {
    "user@example.com": {
      "token": "<twoFactorAuthenticationId>",
      "deviceName": "Homebridge (hostname)",
      "enrolledAt": "2026-08-31T20:00:00Z",
      "updatedAt": "2026-08-31T20:00:00Z"
    }
  }
}
```

Resolution order at startup: `auth.json` entry for `username`, else `config.twoFactorToken` (which is then written into `auth.json`), else none. The platform, the Config UI server, and the CLI all use `auth-store.ts`. Rotated tokens are written back with a new `updatedAt`.

## Config UI wizard

Built with `@homebridge/plugin-ui-utils`. The settings page shows a status card:
- Not signed in: "Sign in" button.
- Signed in: username, device name, enrolled date, "Test connection", "Forget device".

Sign-in flow, driven by `server.js` calling `AlarmDotComClient`:
1. Credentials form (pre-filled from config). `client.login()`.
2. On `OtpRequired`: method picker (app / SMS to masked number / email to masked address). Skipped when exactly one method is enabled. For SMS or email, call the send endpoint.
3. Code entry, `autocomplete="one-time-code"`. `client.verifyOtp()` then `client.trustDevice()`. 422 shows "That code was not accepted" and stays on the form.
4. Success: write `auth.json`, show device summary (n partitions, n sensors), save username/password through the normal schema form.

Errors are rendered with the same remedies the platform logs (see Error handling). The wizard never stores the password anywhere except the standard config block.

## CLI

`npx homebridge-alarm-dot-com login [--storage-path <dir>] [--username <u>] [--method app|sms|email] [--device-name <name>]`.

Prompts for anything missing; password and code are read without echo. Writes the same `auth.json`. On success prints the system name and device counts. Exit codes: 0 success, 1 invalid credentials or locked out, 2 MFA not set up on the account, 3 invalid code, 4 network or unexpected response.

`npx homebridge-alarm-dot-com logout [--storage-path <dir>] [--username <u>]` removes the stored token.

## Error handling

Typed errors in `src/api/errors.ts`: `InvalidCredentials`, `AccountLocked`, `MfaSetupRequired`, `OtpRequired`, `InvalidOtp`, `SessionExpired`, `NotAuthorized`, `RateLimited`, `AlarmDotComError` (carries status, URL, and `errors[].detail`).

Platform behaviour:
- Startup failure never throws out of the platform. Cached accessories stay registered with `StatusFault` true; the platform retries with the login backoff schedule and logs one line per attempt with a remedy: "Invalid username or password: update the plugin settings", "Multi-factor code required: open the plugin settings and click Sign in", "Enable two-factor authentication at alarm.com, then sign in again", "Account locked by Alarm.com: wait and try again later".
- `InvalidCredentials` and `AccountLocked` stop the retry loop until Homebridge restarts (avoid lockout escalation).
- `NotAuthorized` for a device class logs once and skips that class.
- HomeKit set handlers surface command failures as `HapStatusError(SERVICE_COMMUNICATION_FAILURE)` and revert the optimistic target on the next reconcile.
- Debug logging redacts `Cookie`, `Set-Cookie`, `AjaxRequestUniqueKey`, passwords, and OTP codes.

## Testing

Vitest, run in CI on Node 22 and 24.
- `mapping.ts`: table-driven tests for every row in the HomeKit mapping tables, both directions for partitions.
- `auth-store.ts`: read/write/rotate, file mode, missing file, corrupt file, config seed import.
- `client.ts`: injected `fetch` fed by fixtures in `test/fixtures/` (login HTML, identities, 2FA status trusted and untrusted, `showSuggestedSetup`, wrong-OTP 422, trust-device response, partitions, sensors, water sensors, 403 session expiry, 409, 423, `login_fail` and `LockedOut` redirects). Covers: happy login with token, `OtpRequired` path through trust, cookie rotation persistence, re-login once on 403 with request retry, concurrent callers sharing one login, arming option validation, `forceBypass` 422 retry, batching at 50 ids.
- `websocket.ts`: in-process mock server; event mapping, unknown-device REST fetch debounce, 1008 token refresh, reconnect reconcile, fallback to polling after 5 failures.
- Manual end-to-end against a real account with authenticator-app MFA: wizard enrollment, CLI enrollment, restart without re-prompt, arm stay/away/night/disarm from the Home app, contact and motion events within a few seconds, socket recovery after network loss.

## Release

Package `homebridge-alarm-dot-com` (name is free on npm). Publish from a clean, pushed commit only. `CHANGELOG.md` follows Keep a Changelog. Homebridge verified-plugin conventions: `config.schema.json`, `homebridge-plugin` keyword, no child processes, ESM `dist/index.js`.
