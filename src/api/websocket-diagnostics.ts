import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { channel } from 'node:diagnostics_channel'

import { safeHttpStatus, safeNetworkErrorCode } from './errors.js'

const handshakeScope = new AsyncLocalStorage<object>()
const requestCreated = channel('undici:request:create')
const responseHeaders = channel('undici:request:headers')
const requestError = channel('undici:request:error')

function headerText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8')
  }
}

function retryAfterSeconds(headers: unknown): number | undefined {
  if (!Array.isArray(headers)) {
    return
  }
  for (let index = 0; index + 1 < headers.length; index += 2) {
    if (headerText(headers[index])?.toLowerCase() !== 'retry-after') {
      continue
    }
    const value = headerText(headers[index + 1])?.trim() ?? ''
    if (/^\d+$/.test(value)) {
      const seconds = Number(value)
      return Number.isSafeInteger(seconds) ? seconds : undefined
    }
    if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
      const date = Date.parse(value)
      return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined
    }
    return
  }
}

interface RequestEvent {
  request?: { upgrade?: string }
  response?: { statusCode?: unknown, headers?: unknown }
  error?: unknown
}

/** Observe only the upgrade created by this constructor, even for identical concurrent URLs. */
export function observeWebSocketHandshake<T>(createSocket: () => T) {
  const scope = {}
  let request: RequestEvent['request']
  let status: number | undefined
  let errorCode: string | undefined
  let retryAfter: number | undefined

  // A subscriber exception can become an uncaught exception in Node. Treat
  // unavailable or unfamiliar channel payloads as missing diagnostics.
  function onCreated(message: unknown) {
    try {
      if (!request && handshakeScope.getStore() === scope) {
        const candidate = (message as RequestEvent | undefined)?.request
        if (candidate?.upgrade === 'websocket') {
          request = candidate
        }
      }
    } catch {}
  }

  function onHeaders(message: unknown) {
    try {
      const event = message as RequestEvent | undefined
      if (request && event?.request === request) {
        status = safeHttpStatus(event.response?.statusCode)
        retryAfter = retryAfterSeconds(event.response?.headers)
      }
    } catch {}
  }

  function onError(message: unknown) {
    try {
      const event = message as RequestEvent | undefined
      if (request && event?.request === request) {
        errorCode = safeNetworkErrorCode(event.error)
      }
    } catch {}
  }

  function stop() {
    requestCreated.unsubscribe(onCreated)
    responseHeaders.unsubscribe(onHeaders)
    requestError.unsubscribe(onError)
    request = undefined
  }

  requestCreated.subscribe(onCreated)
  responseHeaders.subscribe(onHeaders)
  requestError.subscribe(onError)
  try {
    const socket = handshakeScope.run(scope, createSocket)
    return { socket, stop, details: () => ({ status, retryAfter, errorCode }) }
  } catch (error) {
    stop()
    throw error
  }
}
