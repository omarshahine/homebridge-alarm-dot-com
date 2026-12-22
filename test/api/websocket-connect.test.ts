import type { Socket } from 'node:net'

import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { connectTcp } from '../../src/api/websocket-connect.js'

const addresses = [
  { address: '127.0.0.1', family: 4 },
  { address: '127.0.0.2', family: 4 },
  { address: '127.0.0.3', family: 4 },
]

function fixture() {
  vi.useFakeTimers()
  const sockets: (EventEmitter & { destroy: ReturnType<typeof vi.fn> })[] = []
  const dial = vi.fn<(options: { host: string, port: number }) => Socket>(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    sockets.push(socket)
    return socket as unknown as Socket
  })
  const controller = new AbortController()
  const result = connectTcp('localhost', 8443, controller.signal, 0, async () => addresses, dial)
  return { sockets, dial, controller, result }
}

describe('websocket TCP connector', () => {
  afterEach(() => vi.useRealTimers())

  it('tries the next IPv4 address after the first stays silent', async () => {
    const { result, sockets, dial } = fixture()
    await vi.advanceTimersByTimeAsync(800)
    expect(dial.mock.calls.map(([options]) => options.host)).toEqual(['127.0.0.1', '127.0.0.2'])
    expect(sockets[0].destroy).toHaveBeenCalledOnce()
    sockets[1].emit('connect')
    await expect(result).resolves.toBe(sockets[1])
    expect(sockets[1].destroy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports one timeout after the bounded set of addresses stays silent', async () => {
    const { result, sockets, dial } = fixture()
    const rejected = expect(result).rejects.toMatchObject({ code: 'UND_ERR_CONNECT_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(2400)
    await rejected
    expect(dial).toHaveBeenCalledTimes(3)
    expect(sockets.every(socket => socket.destroy.mock.calls.length === 1)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops during the address sequence and clears the active socket and timer', async () => {
    const { result, sockets, dial, controller } = fixture()
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(800)
    controller.abort()
    await rejected
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(2400)
    expect(dial).toHaveBeenCalledTimes(2)
    expect(sockets.every(socket => socket.destroy.mock.calls.length === 1)).toBe(true)
  })

  it('ends the sequence on an explicit connection error', async () => {
    const { result, sockets, dial } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    sockets[0].emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
    await expect(result).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(dial).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
