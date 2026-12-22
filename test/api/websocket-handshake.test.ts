import type { Server, Socket } from 'node:net'

import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createServer } from 'node:net'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { EventStream } from '../../src/api/websocket.js'

const streams: EventStream[] = []
const sockets = new Set<Socket>()
const servers = new Set<Server>()

async function listen(receive: (socket: Socket) => void) {
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.once('data', () => receive(socket))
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
    url: `ws://127.0.0.1:${address.port}/?auth=sample-token`,
    close: () => closeServer(server),
  }
}

function closeServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
}

function makeStream(url: string, maxFailuresBeforeFallback = 1) {
  const warn = vi.fn()
  const debug = vi.fn()
  const stream = new EventStream({
    getUrl: async () => url,
    maxFailuresBeforeFallback,
    logger: { warn, debug, info: vi.fn(), error: vi.fn() },
  })
  streams.push(stream)
  return { stream, warn, debug }
}

function respond(socket: Socket, status: number, retryAfter = '17') {
  socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\nRetry-After: ${retryAfter}\r\nX-Example: sample-account\r\n\r\n`)
}

describe('native WebSocket handshake diagnostics', () => {
  afterEach(async () => {
    for (const stream of streams.splice(0)) {
      stream.stop()
    }
    for (const socket of sockets) {
      socket.destroy()
    }
    await Promise.all(Array.from(servers, closeServer))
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

  it.each([
    ['refused', 'ECONNREFUSED'],
    ['reset', 'ECONNRESET'],
    ['tls', 'ERR_SSL_WRONG_VERSION_NUMBER'],
  ])('reports an allowlisted code for a %s failure', async (failure, code) => {
    const server = await listen((socket) => {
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
    const { stream, warn } = makeStream(url)
    const fallback = once(stream, 'fallback')
    stream.start()
    await fallback
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${code} x1`))
  })

  it('summarizes the whole failure streak without reusing a previous attempt’s details', async () => {
    const actions = [
      (socket: Socket) => respond(socket, 429),
      (socket: Socket) => respond(socket, 429),
      (socket: Socket) => socket.resetAndDestroy(),
    ]
    const server = await listen(socket => actions.shift()!(socket))
    const { stream, warn } = makeStream(server.url, 3)
    const first = once(stream, 'disconnected')
    stream.start()
    await first
    const second = once(stream, 'disconnected')
    stream.reconnect()
    await second
    const fallback = once(stream, 'fallback')
    stream.reconnect()
    await fallback
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('HTTP 429 x2, ECONNRESET x1'))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Retry-After'))
  })

  it('keeps concurrent identical URLs separate and unsubscribes after stopping a pending attempt', async () => {
    const first = Promise.withResolvers<Socket>()
    const second = Promise.withResolvers<Socket>()
    const pending = Promise.withResolvers<Socket>()
    const arrivals = [first, second, pending]
    const server = await listen(socket => arrivals.shift()!.resolve(socket))
    const a = makeStream(server.url)
    const b = makeStream(server.url)
    const c = makeStream(server.url)
    const channels = ['create', 'headers', 'error'].map(name => channel(`undici:request:${name}`))
    const initial = channels.map(entry => entry.hasSubscribers)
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
    expect(channels.every(entry => entry.hasSubscribers)).toBe(true)
    c.stream.stop()
    expect(channels.map(entry => entry.hasSubscribers)).toEqual(initial)
    pendingSocket.destroy()
  })
})
