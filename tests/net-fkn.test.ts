import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  netSockets: [] as Array<EventEmitter & {
    host: string
    port: number
    writes: Uint8Array[]
    ended: boolean
    destroyed: boolean
    paused: boolean
    write: (data: Uint8Array, cb?: (err?: Error) => void) => void
    end: () => void
    destroy: () => void
    pause: () => void
    resume: () => void
  }>,
  dgramSockets: [] as Array<EventEmitter & {
    bindCalls: Array<[number, string]>
    sent: Array<{ payload: Uint8Array; port: number; address: string }>
    ttls: number[]
    closed: boolean
    bind: (port: number, address: string) => void
    send: (msg: Uint8Array, port: number, address: string, cb?: (err: Error | null) => void) => void
    setTTL: (ttl: number) => number
    close: () => void
  }>,
}))

vi.mock('@fkn/lib/dns', () => ({
  lookup: vi.fn(async () => [{ address: '127.0.0.1' }]),
}))

vi.mock('@fkn/lib/net', () => ({
  connect: vi.fn((opts: { host: string; port: number }) => {
    const sock = Object.assign(new EventEmitter(), {
      host: opts.host,
      port: opts.port,
      writes: [] as Uint8Array[],
      ended: false,
      destroyed: false,
      paused: false,
      write(data: Uint8Array, cb?: (err?: Error) => void) {
        sock.writes.push(data)
        cb?.()
      },
      end() {
        sock.ended = true
      },
      destroy() {
        sock.destroyed = true
      },
      pause() {
        sock.paused = true
      },
      resume() {
        sock.paused = false
      },
    })
    state.netSockets.push(sock)
    return sock
  }),
}))

vi.mock('@fkn/lib/dgram', () => ({
  createSocket: vi.fn(() => {
    const sock = Object.assign(new EventEmitter(), {
      bindCalls: [] as Array<[number, string]>,
      sent: [] as Array<{ payload: Uint8Array; port: number; address: string }>,
      ttls: [] as number[],
      closed: false,
      bind(port: number, address: string) {
        sock.bindCalls.push([port, address])
      },
      send(msg: Uint8Array, port: number, address: string, cb?: (err: Error | null) => void) {
        sock.sent.push({ payload: new Uint8Array(msg), port, address })
        cb?.(null)
      },
      setTTL(ttl: number) {
        sock.ttls.push(ttl)
        return ttl
      },
      close() {
        if (!sock.closed) {
          sock.closed = true
          sock.emit('close')
        }
      },
    })
    state.dgramSockets.push(sock)
    return sock
  }),
}))

import { createFknNetBackend, createFknUdpTransport } from '../src/net-fkn.ts'
import { DNS_TCP_SENTINEL } from '../src/net-stack.ts'

beforeEach(() => {
  state.netSockets.length = 0
  state.dgramSockets.length = 0
})

describe('net-fkn adapters', () => {
  it('refuses non-53 ports on DNS_TCP_SENTINEL and fails over port 53 across DNS upstreams', async () => {
    const backend = createFknNetBackend(['1.1.1.1', '8.8.8.8'])

    const refusedErrs: Error[] = []
    backend.connect(
      { host: DNS_TCP_SENTINEL, port: 80 },
      {
        onConnect: vi.fn(),
        onData: vi.fn(),
        onEnd: vi.fn(),
        onDrain: vi.fn(),
        onClose: (err) => {
          if (err) refusedErrs.push(err)
        },
      },
    )
    expect(state.netSockets.length).toBe(0)
    await new Promise<void>((r) => queueMicrotask(r))
    expect(refusedErrs.length).toBe(1)

    const onConnect = vi.fn()
    const onData = vi.fn()
    const onClose = vi.fn()
    const conn = backend.connect(
      { host: DNS_TCP_SENTINEL, port: 53 },
      {
        onConnect,
        onData,
        onEnd: vi.fn(),
        onDrain: vi.fn(),
        onClose,
      },
    )

    // Primary upstream fails before connect; must fail over to secondary 8.8.8.8:53.
    expect(state.netSockets.length).toBe(1)
    expect(state.netSockets[0]!.host).toBe('1.1.1.1')
    state.netSockets[0]!.emit('error', new Error('ECONNREFUSED'))

    expect(state.netSockets.length).toBe(2)
    expect(state.netSockets[1]!.host).toBe('8.8.8.8')
    expect(onClose).not.toHaveBeenCalled()

    state.netSockets[1]!.emit('connect')
    expect(onConnect).toHaveBeenCalledTimes(1)
    conn.write(new Uint8Array([0, 2, 1, 2]))
    expect(state.netSockets[1]!.writes.length).toBe(1)

    state.netSockets[1]!.emit('data', new Uint8Array([9, 8]))
    expect(onData).toHaveBeenCalledWith(new Uint8Array([9, 8]))
    backend.close?.()
  })

  it('queues UDP sends + TTL until listening, bounds queue, and closes cleanly on bind failure', () => {
    const transport = createFknUdpTransport()
    const onMessage = vi.fn()
    const onError = vi.fn()
    const onClose = vi.fn()

    const h1 = transport.createSocket({ onMessage, onError, onClose })
    const s1 = state.dgramSockets[0]!
    expect(s1.bindCalls).toEqual([[0, '0.0.0.0']])

    // Queue more than 64 pre-listen packets and pending TTL before 'listening'.
    h1.setTTL?.(12)
    for (let i = 0; i < 70; i++) {
      h1.send(new Uint8Array([i]), 5353, '1.1.1.1')
    }
    expect(s1.sent.length).toBe(0)
    expect(s1.ttls).toEqual([])

    s1.emit('listening')
    expect(s1.ttls).toEqual([12])
    expect(s1.sent.length).toBe(64)
    expect(s1.sent[0]!.payload[0]).toBe(6)
    expect(s1.sent[63]!.payload[0]).toBe(69)

    s1.emit('message', Buffer.from([0xaa, 0xbb]), { address: '1.1.1.1', port: 5353 })
    expect(onMessage).toHaveBeenCalledWith(new Uint8Array([0xaa, 0xbb]), '1.1.1.1', 5353)

    // Bind failure before 'listening' notifies onError and invokes onClose cleanly.
    const onError2 = vi.fn()
    const onClose2 = vi.fn()
    transport.createSocket({ onMessage: vi.fn(), onError: onError2, onClose: onClose2 })
    const s2 = state.dgramSockets[1]!
    s2.emit('error', new Error('bind failed'))
    expect(onError2).toHaveBeenCalledTimes(1)
    expect(onClose2).toHaveBeenCalledTimes(1)

    // Transport-initiated close delivers ev.onClose; explicit transport.close() closes underlying sockets.
    const onClose3 = vi.fn()
    transport.createSocket({ onMessage: vi.fn(), onError: vi.fn(), onClose: onClose3 })
    const s3 = state.dgramSockets[2]!
    s3.emit('listening')
    s3.emit('close')
    expect(onClose3).toHaveBeenCalledTimes(1)

    transport.close?.()
    expect(s1.closed).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })
})
