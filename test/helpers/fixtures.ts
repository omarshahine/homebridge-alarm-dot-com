import { readFileSync } from 'node:fs'

export function fixture<T = unknown>(name: string): T {
  const text = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
  return name.endsWith('.json') ? JSON.parse(text) as T : text as unknown as T
}
