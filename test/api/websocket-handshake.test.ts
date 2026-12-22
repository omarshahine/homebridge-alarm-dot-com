import type { Server, Socket } from 'node:net'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventStream } from '../../src/api/websocket.js'

vi.mock('node:tls', async (importOriginal) => {
  const tls = await importOriginal<typeof import('node:tls')>()
  const { readFileSync } = await import('node:fs')
  // The fixture CA only applies to these loopback tests.
  const ca = readFileSync(new URL('../fixtures/websocket-tls/ca.pem', import.meta.url))
  return {
    ...tls,
    connect: (options: import('node:tls').ConnectionOptions) => tls.connect({ ...options, ca }),
  }
})

const streams: EventStream[] = []
const sockets = new Set<Socket>()
const servers = new Set<Server>()

async function listen(receive: (socket: Socket, request: Buffer) => void, tls = false) {
  const receiveRequest = (socket: Socket) => {
    socket.once('data', request => receive(socket, request))
  }
  const server = tls
    ? createTlsServer({
        key: readFileSync(new URL('../fixtures/websocket-tls/server-key.pem', import.meta.url)),
        cert: readFileSync(new URL('../fixtures/websocket-tls/server.pem', import.meta.url)),
        ALPNProtocols: ['http/1.1'],
      }, receiveRequest)
    : createServer(receiveRequest)
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  servers.add(server)
  server.once('close', () => servers.delete(server))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected a loopback TCP address')
  }
  return {
    url: `${tls ? 'wss' : 'ws'}://127.0.0.1:${address.port}/?auth=sample-token`,
    close: () => closeServer(server),
  }
}

function closeServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
}

function makeStream(url: string, maxFailuresBeforeFallback: number | null = 1) {
  const warn = vi.fn()
  const debug = vi.fn()
  const getUrl = vi.fn(async () => url)
  const stream = new EventStream({
    getUrl,
    maxFailuresBeforeFallback: maxFailuresBeforeFallback ?? undefined,
    random: () => 0.5,
    logger: { warn, debug, info: vi.fn(), error: vi.fn() },
  })
  streams.push(stream)
  return { stream, warn, debug, getUrl }
}

function respond(socket: Socket, status: number, retryAfter: string | null = '17') {
  const retryHeader = retryAfter === null ? '' : `Retry-After: ${retryAfter}\r\n`
  socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n${retryHeader}X-Example: sample-account\r\n\r\n`)
}

function upgrade(socket: Socket, request: Buffer) {
  const key = /^sec-websocket-key: (.+)\r$/im.exec(request.toString())?.[1]
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  const payload = Buffer.from('{"EventType":15,"UnitId":1,"DeviceId":2}')
  socket.write(Buffer.concat([
    Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
    Buffer.from([0x81, payload.length]),
    payload,
  ]))
}

describe('websocket handshake diagnostics', () => {
  afterEach(async () => {
    for (const stream of streams.splice(0)) {
      stream.stop()
    }
    for (const socket of sockets) {
      socket.destroy()
    }
    await Promise.all(Array.from(servers, closeServer))
  })

  it('upgrades a loopback connection and delivers a websocket frame', async () => {
    const server = await listen(upgrade)
    const { stream, warn } = makeStream(server.url)
    const event = once(stream, 'event')
    stream.start()
    await expect(event).resolves.toEqual([expect.objectContaining({ deviceId: '1-2', eventType: 15 })])
    expect(stream.connected).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('sends the original hostname as SNI and delivers frames after a verified TLS upgrade', async () => {
    const receive = vi.fn(upgrade)
    const server = await listen(receive, true)
    const { stream, warn } = makeStream(server.url.replace('127.0.0.1', 'localhost'))
    const event = once(stream, 'event')
    stream.start()
    await expect(event).resolves.toEqual([expect.objectContaining({ deviceId: '1-2', eventType: 15 })])
    expect(receive.mock.calls[0][0]).toMatchObject({ servername: 'localhost', alpnProtocol: 'http/1.1' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('rejects a trusted TLS certificate issued for a different hostname', async () => {
    const receive = vi.fn(upgrade)
    const server = await listen(receive, true)
    const { stream, warn } = makeStream(server.url)
    const fallback = once(stream, 'fallback')
    stream.start()
    await fallback
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ERR_TLS_CERT_ALTNAME_INVALID x1'))
    expect(receive).not.toHaveBeenCalled()
  })

  it('starts fallback once during capped throttle holds and reconnects after the hold', async () => {
    let requests = 0
    const server = await listen((socket, request) => {
      if (++requests < 3) {
        respond(socket, 429, '86400')
      } else {
        upgrade(socket, request)
      }
    })
    const { stream, getUrl } = makeStream(server.url, null)
    const fallback = vi.fn()
    stream.on('fallback', fallback)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const first = once(stream, 'disconnected')
      stream.start()
      await first
      expect(fallback).toHaveBeenCalledOnce()
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(299_999)
      stream.reconnect()
      expect(getUrl).toHaveBeenCalledOnce()

      const second = once(stream, 'disconnected')
      await vi.advanceTimersByTimeAsync(1)
      await second
      expect(fallback).toHaveBeenCalledOnce()

      const connected = once(stream, 'connected')
      await vi.advanceTimersByTimeAsync(300_000)
      await connected
      expect(stream.connected).toBe(true)
      expect(getUrl).toHaveBeenCalledTimes(3)
    } finally {
      stream.stop()
      vi.useRealTimers()
    }
  })

  it.each(['1', null, 'invalid'])('keeps normal backoff with Retry-After %s', async (retryAfter) => {
    const server = await listen(socket => respond(socket, 429, retryAfter))
    const { stream, getUrl } = makeStream(server.url, null)
    const fallback = vi.fn()
    stream.on('fallback', fallback)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const first = once(stream, 'disconnected')
      stream.start()
      await first
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(4999)
      expect(getUrl).toHaveBeenCalledOnce()
      expect(fallback).not.toHaveBeenCalled()
      const second = once(stream, 'disconnected')
      await vi.advanceTimersByTimeAsync(1)
      await second
      expect(getUrl).toHaveBeenCalledTimes(2)
      expect(fallback).not.toHaveBeenCalled()
    } finally {
      stream.stop()
      vi.useRealTimers()
    }
  })

  it.each([403, 429, 503])('reports HTTP %i and a numeric Retry-After', async (status) => {
    const server = await listen(socket => respond(socket, status))
    const { stream, warn } = makeStream(server.url)
    const fallback = once(stream, 'fallback')
    stream.start()
    await fallback
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`HTTP ${status} x1`))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Retry-After 17s'))
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/sample-token|sample-account|127\.0\.0\.1/)
  })

  it.each([403, 429])('respects Retry-After and exponential backoff after HTTP %i', async (status) => {
    let requests = 0
    let reply = '17'
    const server = await listen((socket) => {
      requests++
      respond(socket, status, reply)
    })
    const { stream, getUrl } = makeStream(server.url, null)
    const fallback = vi.fn()
    stream.on('fallback', fallback)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const first = once(stream, 'disconnected')
      stream.start()
      await first
      expect(fallback).toHaveBeenCalledOnce()
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(16_999)
      expect(getUrl).toHaveBeenCalledOnce()
      expect(requests).toBe(1)

      reply = '1'
      const second = once(stream, 'disconnected')
      await vi.advanceTimersByTimeAsync(1)
      await second
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(9_999)
      expect(getUrl).toHaveBeenCalledTimes(2)
      expect(requests).toBe(2)
    } finally {
      stream.stop()
      vi.useRealTimers()
    }
  })

  it.each([
    ['refused', 'ECONNREFUSED'],
    ['reset', 'ECONNRESET'],
    ['tls', 'ERR_SSL_WRONG_VERSION_NUMBER'],
  ])('reports an allowlisted code for a %s failure', async (failure, code) => {
    let received = 0
    const server = await listen((socket) => {
      received++
      if (failure === 'reset') {
        socket.resetAndDestroy()
      } else {
        respond(socket, 400)
      }
    })
    if (failure === 'refused') {
      await server.close()
    }
    const url = failure === 'tls' ? server.url.replace('ws:', 'wss:') : server.url
    const { stream, warn, getUrl } = makeStream(url)
    const fallback = once(stream, 'fallback')
    stream.start()
    await fallback
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${code} x1`))
    expect(getUrl).toHaveBeenCalledOnce()
    expect(received).toBe(failure === 'refused' ? 0 : 1)
  })

  it('attributes a real connect timeout when the loopback peer never answers the TLS handshake', async () => {
    // The TCP connection is real. The peer accepts it and consumes ClientHello
    // but sends no bytes, so the connector itself has to time out.
    const server = await listen(() => {})
    const { stream, warn } = makeStream(server.url.replace('ws:', 'wss:'))
    const disconnected = once(stream, 'disconnected')
    stream.start()
    await expect(disconnected).resolves.toEqual([1006])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('UND_ERR_CONNECT_TIMEOUT x1'))
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/sample-token|127\.0\.0\.1/)
  }, 15_000)

  it('summarizes the whole failure streak without reusing a previous attempt’s details', async () => {
    const actions = [
      (socket: Socket) => respond(socket, 429, '1'),
      (socket: Socket) => respond(socket, 429, '1'),
      (socket: Socket) => socket.resetAndDestroy(),
    ]
    const server = await listen(socket => actions.shift()!(socket))
    const { stream, warn } = makeStream(server.url, 3)
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const first = once(stream, 'disconnected')
      stream.start()
      await first
      const second = once(stream, 'disconnected')
      await vi.advanceTimersByTimeAsync(5000)
      await second
      const fallback = once(stream, 'fallback')
      await vi.advanceTimersByTimeAsync(10_000)
      await fallback
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('HTTP 429 x2, ECONNRESET x1'))
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Retry-After'))
    } finally {
      stream.stop()
      vi.useRealTimers()
    }
  })

  it('keeps concurrent identical URLs separate and closes a pending upgrade on stop', async () => {
    const first = Promise.withResolvers<Socket>()
    const second = Promise.withResolvers<Socket>()
    const pending = Promise.withResolvers<Socket>()
    const arrivals = [first, second, pending]
    const server = await listen(socket => arrivals.shift()!.resolve(socket))
    const a = makeStream(server.url)
    const b = makeStream(server.url)
    const c = makeStream(server.url)
    const aFallback = once(a.stream, 'fallback')
    const bFallback = once(b.stream, 'fallback')
    a.stream.start()
    const aSocket = await first.promise
    b.stream.start()
    const bSocket = await second.promise
    respond(bSocket, 503, 'sample-token')
    respond(aSocket, 403)
    await Promise.all([aFallback, bFallback])
    expect(a.warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 403 x1'))
    expect(b.warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 503 x1'))
    expect(JSON.stringify(b.warn.mock.calls)).not.toMatch(/Retry-After|sample-token/)

    c.stream.start()
    const pendingSocket = await pending.promise
    const closed = once(pendingSocket, 'close')
    c.stream.stop()
    await closed
    expect(c.warn).not.toHaveBeenCalled()
  })
})
