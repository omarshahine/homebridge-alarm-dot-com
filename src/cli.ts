#!/usr/bin/env node
import type { FetchLike } from './api/http.js'
import type { OtpMethodInfo } from './ui/handlers.js'

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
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
  ${PLUGIN_NAME} login  [--username <u>] [--method app|sms|email] [--storage-path <dir>] [--device-name <name>]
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
    'device-name': { type: 'string' as const },
    'help': { type: 'boolean' as const, short: 'h' },
    'version': { type: 'boolean' as const, short: 'v' },
  }
  let parsed: { values: Record<string, string | boolean | undefined>, positionals: string[] }
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true }) as { values: Record<string, string | boolean | undefined>, positionals: string[] }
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

  const storagePath = (typeof parsed.values['storage-path'] === 'string' ? parsed.values['storage-path'] : undefined) ?? deps.defaultStoragePath ?? process.env.HOMEBRIDGE_STORAGE_PATH ?? join(homedir(), '.homebridge')
  const deviceNameArg = typeof parsed.values['device-name'] === 'string' ? parsed.values['device-name'] : undefined
  const handlers = new UiHandlers({ storagePath, fetch: deps.fetch, hostname: deps.hostname, deviceName: deviceNameArg })
  const usernameArg = typeof parsed.values.username === 'string' ? parsed.values.username : undefined
  const username = usernameArg?.trim() || await io.prompt('Alarm.com username: ')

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

    const methodArg = typeof parsed.values.method === 'string' ? parsed.values.method : undefined
    const chosen = await chooseMethod(login.methods, methodArg, io)
    if (chosen.needsCode) {
      await handlers.requestCode({ sessionId: login.sessionId, method: chosen.method })
      io.out(`Code sent (${chosen.label}).`)
    }
    const code = (await io.promptHidden('Verification code: ')).trim()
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
