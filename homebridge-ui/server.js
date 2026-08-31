import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils'

// eslint-disable-next-line antfu/no-import-dist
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
