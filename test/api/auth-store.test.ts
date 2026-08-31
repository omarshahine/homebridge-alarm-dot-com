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

describe('authStore', () => {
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
