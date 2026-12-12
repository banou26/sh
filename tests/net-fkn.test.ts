import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ip4, ip4str, type IpTunnelEndReason } from '../src/net-stack.ts'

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
  ipTunnels: [] as Array<{
    ipv4: string
    mtu: number
    sent: Uint8Array[]
    closed: boolean
    closeCalls: number
    deliver: (pkt: Uint8Array) => void
  }>,
  realConnect: null as ((opts: { host: string; port: number; allowHalfOpen?: boolean }) => unknown) | null,
}))

vi.mock('@fkn/lib/ip', () => ({
  openTunnel: vi.fn(async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let resolveClosed!: (end: { reason: IpTunnelEndReason }) => void
    const sent: Uint8Array[] = []
    const rec = {
      ipv4: '198.18.0.2',
      mtu: 1500,
      sent,
      closed: false,
      closeCalls: 0,
      deliver: (pkt: Uint8Array) => {
        if (!rec.closed) controller.enqueue(new Uint8Array(pkt))
      },
    }
    state.ipTunnels.push(rec)
    const finish = (reason: IpTunnelEndReason) => {
      if (rec.closed) return
      rec.closed = true
      try {
        controller.close()
      } catch {}
      resolveClosed({ reason })
    }
    return {
      ipv4: rec.ipv4,
      mtu: rec.mtu,
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
        cancel() {
          finish('closed')
        },
      }),
      send(pkt: Uint8Array) {
        if (rec.closed) return false
        sent.push(new Uint8Array(pkt))
        return true
      },
      closed: new Promise<{ reason: IpTunnelEndReason }>((resolve) => {
        resolveClosed = resolve
      }),
      close: async () => {
        rec.closeCalls += 1
        finish('closed')
      },
    }
  }),
}))

vi.mock('@fkn/lib/dns', () => ({
  lookup: vi.fn(async () => [{ address: '127.0.0.1' }]),
}))

vi.mock('@fkn/lib/net', () => ({
  connect: vi.fn((opts: { host: string; port: number; allowHalfOpen?: boolean }) => {
    if (state.realConnect) return state.realConnect(opts)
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

import { createFknIpTunnelTransport, createFknNetBackend, createFknNetStack, createFknUdpTransport } from '../src/net-fkn.ts'
import { DNS_TCP_SENTINEL } from '../src/net-stack.ts'

beforeEach(() => {
  state.netSockets.length = 0
  state.dgramSockets.length = 0
  state.ipTunnels.length = 0
  state.realConnect = null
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

  it('delegates createFknIpTunnelTransport and createFknNetStack off-link ICMP to @fkn/lib/ip', async () => {
    const direct = createFknIpTunnelTransport()
    const opened = await direct.openTunnel()
    expect(opened.ipv4).toBe('198.18.0.2')
    expect(opened.mtu).toBe(1500)
    await opened.close()
    expect(state.ipTunnels.length).toBe(1)
    expect(state.ipTunnels[0]!.closeCalls).toBe(1)

    const stack = createFknNetStack()
    const frames: Uint8Array[] = []
    stack.attach({
      receiveFrame: (f: Uint8Array) => frames.push(new Uint8Array(f)),
    } as never)

    const icmpEcho = new Uint8Array([8, 0, 0xf7, 0xf9, 0, 1, 0, 1, 0xaa, 0xbb])
    const eth = new Uint8Array(14 + 20 + icmpEcho.length)
    eth.set([0x52, 0x55, 0x0a, 0x00, 0x02, 0x02, 0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 0x08, 0x00], 0)
    eth[14] = 0x45
    const dv = new DataView(eth.buffer)
    dv.setUint16(16, 20 + icmpEcho.length)
    eth[22] = 64
    eth[23] = 1
    dv.setUint32(26, ip4('10.0.2.15'))
    dv.setUint32(30, ip4('1.1.1.1'))
    eth.set(icmpEcho, 34)

    stack.send(eth)
    await new Promise((r) => setTimeout(r, 15))
    expect(state.ipTunnels.length).toBe(2)
    expect(state.ipTunnels[1]!.sent.length).toBe(1)
    const sent = state.ipTunnels[1]!.sent[0]!
    expect(ip4str(new DataView(sent.buffer).getUint32(12))).toBe('198.18.0.2')
    expect(sent[8]).toBe(63)

    const reply = new Uint8Array(sent)
    const rdv = new DataView(reply.buffer)
    rdv.setUint32(12, ip4('1.1.1.1'))
    rdv.setUint32(16, ip4('198.18.0.2'))
    reply[20] = 0
    state.ipTunnels[1]!.deliver(reply)
    await new Promise((r) => setTimeout(r, 15))
    expect(frames.length).toBe(1)
    expect(ip4str(new DataView(frames[0]!.buffer).getUint32(30))).toBe('10.0.2.15')
    stack.close()
  })

  it('keeps the guest side open after a server half-close and delivers its last data and FIN', async () => {
    const { Socket } = await vi.importActual<typeof import('@fkn/lib/net')>('@fkn/lib/net')
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let server!: ReadableStreamDefaultController<Uint8Array>
    const relay = { received: [] as string[], fin: false, teardown: [] as string[] }
    const connection = {
      localAddress: '198.18.0.2',
      localFamily: 'IPv4',
      localPort: 40000,
      remoteAddress: '93.184.216.34',
      remoteFamily: 'IPv4',
      remotePort: 7777,
      dataReadableStream: new ReadableStream<Uint8Array>({
        start(c) {
          server = c
        },
      }),
      // The relay drops whatever reaches it after the socket was torn down.
      dataWritableStream: new WritableStream<Uint8Array>({
        write(chunk) {
          if (relay.teardown.length === 0) relay.received.push(decoder.decode(chunk))
        },
        close() {
          if (relay.teardown.length === 0) relay.fin = true
        },
      }),
      end: async () => {
        relay.teardown.push('end')
      },
      destroy: async () => {
        relay.teardown.push('destroy')
      },
    }
    // What the library's connect builds, with this relay connection in place of the broker's.
    state.realConnect = (opts) =>
      new Socket({ allowHalfOpen: opts.allowHalfOpen, connection: Promise.resolve(connection as never) })

    const ev = { onConnect: vi.fn(), onData: vi.fn(), onEnd: vi.fn(), onDrain: vi.fn(), onClose: vi.fn() }
    const conn = createFknNetBackend().connect({ host: '93.184.216.34', port: 7777 }, ev)
    await vi.waitFor(() => expect(ev.onConnect).toHaveBeenCalled())
    conn.write(encoder.encode('first'))
    server.close()
    await vi.waitFor(() => expect(ev.onEnd).toHaveBeenCalled())

    // unkernel's TcpConn hands over the guest's last segment and its FIN, then destroys once both sides are done.
    conn.write(encoder.encode('second'))
    conn.end()
    conn.destroy()
    await vi.waitFor(() => expect(relay.teardown).toEqual(['end']))
    expect(relay.received).toEqual(['first', 'second'])
    expect(relay.fin).toBe(true)
    expect(ev.onClose).not.toHaveBeenCalled()
  })
})
