import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string }

export const PLATFORM_NAME = 'AlarmDotCom'
export const PLUGIN_NAME = 'homebridge-alarm-dot-com'
export const PLUGIN_VERSION: string = pkg.version
export const USER_AGENT = `${PLUGIN_NAME}/${PLUGIN_VERSION}`
