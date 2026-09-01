import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { name: string, version: string }

export const PLATFORM_NAME = 'AlarmDotCom'
// Must match the npm package name exactly; Homebridge keys accessory
// registration and the plugin cache on it.
export const PLUGIN_NAME: string = pkg.name
export const PLUGIN_VERSION: string = pkg.version
export const USER_AGENT = `homebridge-alarm-dot-com/${PLUGIN_VERSION}`
