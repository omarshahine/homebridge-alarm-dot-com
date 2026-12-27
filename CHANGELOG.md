# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Live update fallback logs summarize connection failures, and token request warnings identify sign-in problems and timeouts without exposing account details.

### Fixed

- Live updates move on from unanswered TCP connections within a bounded reconnect attempt. WebSocket upgrade failures retain their diagnostic codes and respect server retry delays for HTTP 403 and 429 responses.
- Polling starts during extended WebSocket retry delays or when live updates remain unavailable for a polling interval.
- A slow refresh no longer replaces a newer panel state in HomeKit, for example after an arm or disarm command with a lost response.

## [0.1.2] - 2026-09-01

### Fixed

- Added the `supports-hap` keyword and inlined the arming-mode schema definition (Homebridge verification requirements).

## [0.1.1] - 2026-09-01

### Fixed

- config.schema.json now declares required fields at the object level per JSON Schema (Homebridge verification requirement).

## [0.1.0] - 2026-08-31

### Added

- Alarm.com login with two-factor enrollment (authenticator app, SMS, email) from the Homebridge UI or `npx homebridge-alarm-dot-com login`.
- Trusted-device token persistence with automatic rotation handling.
- Single long-lived session with keep-alive and context reload; re-login only on 401/403.
- WebSocket live updates with reconnect backoff and polling fallback.
- Security System accessory per partition with Stay, Away, Night, and Off; alarm-triggered state; per-mode arming options with silent arming on by default.
- Contact, motion, glass-break, smoke, carbon monoxide, and leak sensor accessories with battery, fault, tamper, and bypass status.
