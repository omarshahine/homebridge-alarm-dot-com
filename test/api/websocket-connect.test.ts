import type { Socket } from 'node:net'

import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { connectTcp } from '../../src/api/websocket-connect.js'

const addresses = [
  { address: '127.0.0.1', family: 4 },
  { address: '127.0.0.2', family: 4 },
  { address: '127.0.0.3', family: 4 },
]

function fixture(attemptIndex = 0, resolve = async () => addresses) {
  vi.useFakeTimers()
  const sockets: (EventEmitter & { destroy: ReturnType<typeof vi.fn> })[] = []
  const dial = vi.fn<(options: { host: string, port: number }) => Socket>(() => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    sockets.push(socket)
    return socket as unknown as Socket
  })
  const controller = new AbortController()
  const result = connectTcp('localhost', 8443, controller.signal, attemptIndex, resolve, dial)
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
    await vi.advanceTimersByTimeAsync(2799)
    expect(sockets[2].destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(dial).toHaveBeenCalledTimes(3)
    expect(sockets.every(socket => socket.destroy.mock.calls.length === 1)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows the last dial to connect after a SYN retransmission interval', async () => {
    const { result, sockets } = fixture()
    await vi.advanceTimersByTimeAsync(2600)
    sockets[2].emit('connect')
    await expect(result).resolves.toBe(sockets[2])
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

  it.each(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'])('tries IPv4 after IPv6 fails with %s', async (code) => {
    const { result, sockets, dial } = fixture(0, async () => [{ address: '::1', family: 6 }, ...addresses])
    const settled = result.catch(error => error)
    await vi.advanceTimersByTimeAsync(0)
    sockets[0].emit('error', Object.assign(new Error('connect failed'), { code }))
    await vi.advanceTimersByTimeAsync(0)
    expect(dial.mock.calls.map(([options]) => options.host)).toEqual(['::1', '127.0.0.1'])
    sockets[1].emit('connect')
    await expect(settled).resolves.toBe(sockets[1])
    expect(sockets[0].destroy).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves the last connection error when the address budget runs out', async () => {
    const { result, sockets, dial } = fixture()
    const settled = result.catch(error => error)
    for (const [index, code] of ['ENETUNREACH', 'ECONNREFUSED', 'ECONNRESET'].entries()) {
      await vi.advanceTimersByTimeAsync(0)
      sockets[index]?.emit('error', Object.assign(new Error('connect failed'), { code }))
    }
    await expect(settled).resolves.toMatchObject({ code: 'ECONNRESET' })
    expect(dial).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([1, 2, 3, 4, 5, 6])('rotates the starting address across all %i DNS results', async (count) => {
    const results = Array.from({ length: count }, (_, index) => ({ address: `127.0.0.${index + 1}`, family: 4 }))
    const starts = []
    for (let attempt = 0; attempt <= count; attempt++) {
      const { result, sockets, dial } = fixture(attempt, async () => results)
      await vi.advanceTimersByTimeAsync(0)
      starts.push(dial.mock.calls[0][0].host)
      sockets[0].emit('connect')
      await result
    }
    expect(starts).toEqual([...results.map(entry => entry.address), results[0].address])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('times out a stalled lookup before dialing and ignores late DNS results', async () => {
    const lookup = Promise.withResolvers<typeof addresses>()
    const { result, dial } = fixture(0, () => lookup.promise)
    const rejected = expect(result).rejects.toMatchObject({ code: 'EAI_AGAIN' })
    await vi.advanceTimersByTimeAsync(2000)
    lookup.resolve(addresses)
    await rejected
    expect(dial).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts a stalled lookup and clears its timer', async () => {
    const lookup = Promise.withResolvers<typeof addresses>()
    const { result, controller, dial } = fixture(0, () => lookup.promise)
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    lookup.resolve(addresses)
    await rejected
    expect(dial).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
