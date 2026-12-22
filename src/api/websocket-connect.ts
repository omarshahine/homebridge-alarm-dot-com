import type { LookupAddress } from 'node:dns'
import type { Socket } from 'node:net'

import { lookup } from 'node:dns/promises'
import { createConnection, isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'

import { errors } from 'undici'

const TCP_ATTEMPT_MS = 800
const TCP_ATTEMPTS = 3
const FINAL_TCP_ATTEMPT_MS = 1200
const DNS_TIMEOUT_MS = 2000
const TLS_TIMEOUT_MS = 10_000

function lookupWithDeadline(hostname: string, signal: AbortSignal, lookupAll: (hostname: string) => Promise<LookupAddress[]>): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(Object.assign(new Error('Websocket DNS lookup timed out'), { code: 'EAI_AGAIN' }))
    }, DNS_TIMEOUT_MS)
    timer.unref()

    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }

    function abort() {
      cleanup()
      reject(signal.reason)
    }

    signal.addEventListener('abort', abort, { once: true })
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return lookupAll(hostname)
    }).finally(cleanup).then(resolve, reject)
  })
}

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
  lookupAll: (hostname: string) => Promise<LookupAddress[]> = hostname => lookup(hostname, { all: true }),
  dial: (options: { host: string, port: number }) => Socket = createConnection,
): Promise<Socket> {
  signal.throwIfAborted()
  const addresses = isIP(hostname) ? [hostname] : [...new Set((await lookupWithDeadline(hostname, signal, lookupAll)).map(entry => entry.address))]
  if (!addresses.length) {
    throw Object.assign(new Error('No addresses for websocket host'), { code: 'ENOTFOUND' })
  }

  const addressOffset = attemptIndex % addresses.length
  const candidates = [...addresses.slice(addressOffset), ...addresses.slice(0, addressOffset)]
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const host = candidates.shift()!
    const finalAttempt = attempt === TCP_ATTEMPTS
    // Give the last dial time for a SYN retransmission while bounding the
    // full dial sequence. Revisit silent addresses only after untried ones.
    const timeout = finalAttempt ? FINAL_TCP_ATTEMPT_MS : TCP_ATTEMPT_MS
    try {
      return await waitForConnection(dial({ host, port }), 'connect', timeout, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof errors.ConnectTimeoutError) {
        candidates.push(host)
      }
      if (finalAttempt || !candidates.length) {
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
