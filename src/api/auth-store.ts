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
