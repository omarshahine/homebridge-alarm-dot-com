import type { Dispatcher } from 'undici'

import { Client, WebSocket } from 'undici'

import { safeHttpStatus, safeNetworkErrorCode } from './errors.js'
import { connectWebSocket } from './websocket-connect.js'

function retryAfterSeconds(header: unknown): number | undefined {
  if (typeof header !== 'string') {
    return
  }
  const value = header.trim()
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) ? seconds : undefined
  }
  if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    const date = Date.parse(value)
    return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined
  }
}

export interface HandshakeDetails {
  status?: number
  retryAfter?: number
  errorCode?: string
}

export function createWebSocket(url: string, signal: AbortSignal, attemptIndex: number) {
  const origin = new URL(url)
  origin.protocol = origin.protocol === 'wss:' ? 'https:' : 'http:'
  const details: HandshakeDetails = {}
  const client = new Client(origin.origin, {
    connect(options, callback) {
      void connectWebSocket(options, signal, attemptIndex).then((socket) => {
        if (signal.aborted) {
          socket.destroy()
          callback(signal.reason, null)
        } else {
          callback(null, socket)
        }
      }, (error) => {
        details.errorCode = safeNetworkErrorCode(error)
        callback(error, null)
      })
    },
  })
  // The dispatcher has the error and HTTP headers before the WebSocket
  // collapses a failed upgrade to close code 1006.
  const observe: Dispatcher.DispatcherComposeInterceptor = dispatch => (options, handler) => dispatch(options, {
    onRequestStart: (...args) => handler.onRequestStart?.(...args),
    onRequestUpgrade: (...args) => handler.onRequestUpgrade?.(...args),
    onResponseStarted: () => handler.onResponseStarted?.(),
    onResponseStart(...args) {
      const [, status, headers] = args
      details.status = safeHttpStatus(status)
      details.retryAfter = retryAfterSeconds(headers['retry-after'])
      handler.onResponseStart?.(...args)
    },
    onResponseData: (...args) => handler.onResponseData?.(...args),
    onResponseEnd: (...args) => handler.onResponseEnd?.(...args),
    onResponseError(...args) {
      details.errorCode ??= safeNetworkErrorCode(args[1])
      handler.onResponseError?.(...args)
    },
  })
  function dispose() {
    void client.destroy()
  }
  try {
    const socket = new WebSocket(url, { dispatcher: client.compose(observe) })
    return { socket, dispose, details }
  } catch (error) {
    dispose()
    throw error
  }
}
