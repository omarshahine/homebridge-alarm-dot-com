import type { LookupAddress } from 'node:dns'
import type { Socket } from 'node:net'

import { lookup } from 'node:dns/promises'
import { createConnection, isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'

import { errors } from 'undici'

const TCP_ATTEMPT_MS = 800
const TCP_ATTEMPTS = 3
const TLS_TIMEOUT_MS = 10_000

function waitForConnection(socket: Socket, event: 'connect' | 'secureConnect', timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new errors.ConnectTimeoutError()), timeoutMs)
    timer.unref()

    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.off(event, connected)
      socket.off('error', fail)
    }

    function connected() {
      cleanup()
      resolve(socket)
    }

    function fail(error: unknown) {
      cleanup()
      socket.destroy()
      reject(error)
    }

    function abort() {
      fail(signal.reason)
    }

    socket.once(event, connected)
    socket.once('error', fail)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) {
      abort()
    }
  })
}

export async function connectTcp(
  hostname: string,
  port: number,
  signal: AbortSignal,
  attemptIndex = 0,
  resolve: (hostname: string) => Promise<LookupAddress[]> = hostname => lookup(hostname, { all: true }),
  dial: (options: { host: string, port: number }) => Socket = createConnection,
): Promise<Socket> {
  signal.throwIfAborted()
  const addresses = isIP(hostname) ? [hostname] : [...new Set((await resolve(hostname)).map(entry => entry.address))]
  if (!addresses.length) {
    throw Object.assign(new Error('No addresses for websocket host'), { code: 'ENOTFOUND' })
  }

  // A silent SYN gets a short deadline. Visit other addresses first, then
  // redial if DNS returned fewer addresses than the attempt limit.
  const addressOffset = (attemptIndex * TCP_ATTEMPTS) % addresses.length
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const host = addresses[(addressOffset + attempt - 1) % addresses.length]
    try {
      return await waitForConnection(dial({ host, port }), 'connect', TCP_ATTEMPT_MS, signal)
    } catch (error) {
      if (!(error instanceof errors.ConnectTimeoutError) || attempt === TCP_ATTEMPTS) {
        throw error
      }
    }
  }
}

export async function connectWebSocket(
  { hostname, port, protocol }: { hostname: string, port: string, protocol: string },
  signal: AbortSignal,
  attemptIndex: number,
): Promise<Socket> {
  // Undici uses the URL hostname, including brackets on IPv6 literals.
  const host = hostname.replace(/^\[(.*)\]$/, '$1')
  const secure = protocol === 'https:'
  const tcp = await connectTcp(host, Number(port || (secure ? 443 : 80)), signal, attemptIndex)
  if (signal.aborted) {
    tcp.destroy()
    signal.throwIfAborted()
  }
  tcp.setNoDelay(true)
  tcp.setKeepAlive(true, 60_000)
  if (!secure) {
    return tcp
  }
  // The selected IP is only for TCP. TLS verifies the original hostname and
  // sends it as SNI for DNS names.
  try {
    return await waitForConnection(connectTls({
      socket: tcp,
      host,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
    }), 'secureConnect', TLS_TIMEOUT_MS, signal)
  } catch (error) {
    tcp.destroy()
    throw error
  }
}
