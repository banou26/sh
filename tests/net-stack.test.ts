import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'
import { describe, expect, it, vi } from 'vitest'

import {
  DNS_TCP_SENTINEL,
  FknNetStack,
  ip4,
  ip4str,
  rewriteInboundIpv4,
  rewriteOutboundIpv4,
  updateChecksum32,
  type IcmpErrorNotice,
  type IcmpReply,
  type IcmpTransport,
  type IpTunnelEndReason,
  type IpTunnelErrorCode,
  type IpTunnelHandle,
  type IpTunnelTransport,
  type UdpSocketEvents,
  type UdpSocketHandle,
  type UdpTransport,
} from '../src/net-stack.ts'

const GUEST_MAC = Uint8Array.of(0x52, 0x54, 0x00, 0x12, 0x34, 0x56)
const GW_MAC = Uint8Array.of(0x52, 0x55, 0x0a, 0x00, 0x02, 0x02)

function onesComplementSum(u8: Uint8Array, off: number, len: number, initial = 0): number {
  let s = initial
  let i = off
  for (; i + 1 < off + len; i += 2) {
    s += (u8[i]! << 8) | u8[i + 1]!
  }
  if (i < off + len) s += u8[i]! << 8
  while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 0x10000)
  return ~s & 0xffff
}

function buildEthIpv4(opts: {
  src: string
  dst: string
  proto: number
  ttl?: number
  ipId?: number
  flagsFrag?: number
  payload: Uint8Array
}): Uint8Array {
  const f = new Uint8Array(34 + opts.payload.length)
  f.set(GW_MAC, 0)
  f.set(GUEST_MAC, 6)
  f[12] = 0x08
  f[13] = 0x00
  const dv = new DataView(f.buffer)
  f[14] = 0x45
  dv.setUint16(16, 20 + opts.payload.length)
  dv.setUint16(18, opts.ipId ?? 1)
  dv.setUint16(20, opts.flagsFrag ?? 0)
  f[22] = opts.ttl ?? 64
  f[23] = opts.proto
  dv.setUint32(26, ip4(opts.src))
  dv.setUint32(30, ip4(opts.dst))
  dv.setUint16(24, onesComplementSum(f, 14, 20))
  f.set(opts.payload, 34)
  return f
}

function buildUdp(sport: number, dport: number, payload: Uint8Array): Uint8Array {
  const u = new Uint8Array(8 + payload.length)
  const dv = new DataView(u.buffer)
  dv.setUint16(0, sport)
  dv.setUint16(2, dport)
  dv.setUint16(4, u.length)
  u.set(payload, 8)
  return u
}

function buildIcmpEcho(id: number, seq: number, payload: Uint8Array): Uint8Array {
  const b = new Uint8Array(8 + payload.length)
  const dv = new DataView(b.buffer)
  b[0] = 8
  b[1] = 0
  dv.setUint16(4, id)
  dv.setUint16(6, seq)
  b.set(payload, 8)
  dv.setUint16(2, onesComplementSum(b, 0, b.length))
  return b
}

function buildDnsQuery(txid: number, name: string, qtype = 1): Uint8Array {
  const labels = name.split('.').map((p) => new TextEncoder().encode(p))
  const qnameLen = labels.reduce((acc, l) => acc + 1 + l.length, 1)
  const q = new Uint8Array(12 + qnameLen + 4)
  const dv = new DataView(q.buffer)
  dv.setUint16(0, txid)
  dv.setUint16(2, 0x0100)
  dv.setUint16(4, 1)
  let off = 12
  for (const label of labels) {
    q[off++] = label.length
    q.set(label, off)
    off += label.length
  }
  q[off++] = 0
  dv.setUint16(off, qtype)
  dv.setUint16(off + 2, 1)
  return q
}

function buildUdpWithChecksum(src: string, sport: number, dst: string, dport: number, payload: Uint8Array): Uint8Array {
  const u = buildUdp(sport, dport, payload)
  const srcN = ip4(src)
  const dstN = ip4(dst)
  const pseudo =
    (srcN >>> 16) + (srcN & 0xffff) + (dstN >>> 16) + (dstN & 0xffff) + 17 + u.length
  const csum = onesComplementSum(u, 0, u.length, pseudo) || 0xffff
  new DataView(u.buffer).setUint16(6, csum)
  return u
}

function buildDhcpDiscover(): Uint8Array {
  const b = new Uint8Array(244)
  b[0] = 1
  b[1] = 1
  b[2] = 6
  b.set([0x12, 0x34, 0x56, 0x78], 4)
  b.set(GUEST_MAC, 28)
  new DataView(b.buffer).setUint32(236, 0x63825363)
  b[240] = 53
  b[241] = 1
  b[242] = 1
  b[243] = 255
  return b
}

function makeMockIpTunnel(ipv4 = '198.18.0.2', mtu = 1500) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let resolveClosed!: (end: { reason: IpTunnelEndReason }) => void
  let isClosed = false
  const sent: Uint8Array[] = []

  const closeWithReason = async (reason: IpTunnelEndReason): Promise<void> => {
    if (isClosed) return
    isClosed = true
    try {
      controller.close()
    } catch {}
    resolveClosed({ reason })
  }

  const handle: IpTunnelHandle = {
    ipv4,
    mtu,
    readable: new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        void closeWithReason('closed')
      },
    }),
    send(pkt) {
      if (isClosed || pkt.byteLength === 0 || pkt.byteLength > mtu) return false
      sent.push(new Uint8Array(pkt))
      return true
    },
    closed: new Promise((resolve) => {
      resolveClosed = resolve
    }),
    close: () => closeWithReason('closed'),
  }

  return {
    handle,
    sent,
    isClosed: () => isClosed,
    deliver: (pkt: Uint8Array) => {
      if (!isClosed) controller.enqueue(new Uint8Array(pkt))
    },
    endFromRelay: (reason: IpTunnelEndReason) => closeWithReason(reason),
  }
}

function parseRawIpv4(pkt: Uint8Array) {
  const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength)
  const ihl = (pkt[0]! & 0x0f) * 4
  const totalLen = dv.getUint16(2)
  const flagsFrag = dv.getUint16(6)
  return {
    ihl,
    totalLen,
    ipId: dv.getUint16(4),
    df: (flagsFrag & 0x4000) !== 0,
    mf: (flagsFrag & 0x2000) !== 0,
    fragOffset: (flagsFrag & 0x1fff) * 8,
    ttl: pkt[8]!,
    proto: pkt[9]!,
    hdrCsumValid: onesComplementSum(pkt, 0, ihl) === 0,
    src: ip4str(dv.getUint32(12)),
    dst: ip4str(dv.getUint32(16)),
    payload: pkt.subarray(ihl, totalLen),
  }
}

function parseFrame(f: Uint8Array) {
  const dv = new DataView(f.buffer, f.byteOffset, f.byteLength)
  const ethType = dv.getUint16(12)
  if (ethType !== 0x0800) return { ethType }
  const ihl = (f[14]! & 0x0f) * 4
  const total = dv.getUint16(16)
  const ipId = dv.getUint16(18)
  const flagsFrag = dv.getUint16(20)
  const ttl = f[22]!
  const proto = f[23]!
  const hdrCsum = onesComplementSum(f, 14, ihl)
  const src = ip4str(dv.getUint32(26))
  const dst = ip4str(dv.getUint32(30))
  const payload = f.slice(14 + ihl, 14 + total)
  return {
    ethType,
    ipId,
    mf: (flagsFrag & 0x2000) !== 0,
    fragOffset: (flagsFrag & 0x1fff) * 8,
    ttl,
    proto,
    hdrCsumValid: hdrCsum === 0,
    src,
    dst,
    payload,
  }
}

function noopBackend(overrides: Partial<NetBackend> = {}): NetBackend {
  return {
    lookup: vi.fn(async () => ['93.184.216.34']),
    connect: vi.fn(
      (_addr: { host: string; port: number }, _ev: NetConnectionEvents): NetConnection => ({
        write() {},
        end() {},
        destroy() {},
        pause() {},
        resume() {},
        buffered: 0,
      }),
    ),
    close: vi.fn(),
    ...overrides,
  }
}

class MockUdpTransport implements UdpTransport {
  sockets: Array<{
    events: UdpSocketEvents
    sent: Array<{ payload: Uint8Array; port: number; address: string }>
    ttls: number[]
    closed: boolean
    handle: UdpSocketHandle
  }> = []
  closed = false

  createSocket(events: UdpSocketEvents): UdpSocketHandle {
    const rec = {
      events,
      sent: [] as Array<{ payload: Uint8Array; port: number; address: string }>,
      ttls: [] as number[],
      closed: false,
      handle: undefined as unknown as UdpSocketHandle,
    }
    rec.handle = {
      send(payload, port, address) {
        rec.sent.push({ payload: new Uint8Array(payload), port, address })
      },
      setTTL(ttl) {
        rec.ttls.push(ttl)
      },
      close() {
        rec.closed = true
        events.onClose()
      },
    }
    this.sockets.push(rec)
    return rec.handle
  }

  close(): void {
    this.closed = true
    for (const s of [...this.sockets]) {
      if (!s.closed) s.handle.close()
    }
  }
}

function attachCapture(stack: FknNetStack): Uint8Array[] {
  const frames: Uint8Array[] = []
  stack.attach({
    receiveFrame: (f: Uint8Array) => {
      frames.push(new Uint8Array(f))
    },
  } as never)
  return frames
}

describe('FknNetStack', () => {
  it('re-assembles out-of-order TX fragments and fragments >MTU RX replies', () => {
    const stack = new FknNetStack({ backend: noopBackend() })
    const out = attachCapture(stack)

    const echo = buildIcmpEcho(0x2a, 7, new Uint8Array(2000).fill(0x5a))
    const frag1 = buildEthIpv4({
      src: '10.0.2.15',
      dst: '10.0.2.2',
      proto: 1,
      ipId: 77,
      flagsFrag: 1480 >>> 3,
      payload: echo.subarray(1480),
    })
    const frag0 = buildEthIpv4({
      src: '10.0.2.15',
      dst: '10.0.2.2',
      proto: 1,
      ipId: 77,
      flagsFrag: 0x2000 | 0,
      payload: echo.subarray(0, 1480),
    })

    stack.send(frag1)
    expect(out.length).toBe(0)
    stack.send(frag0)

    expect(out.length).toBe(2)
    const p0 = parseFrame(out[0]!)
    const p1 = parseFrame(out[1]!)
    expect(p0.hdrCsumValid && p1.hdrCsumValid).toBe(true)
    expect(p0.ipId).toBe(p1.ipId)
    expect(p0.mf).toBe(true)
    expect(p0.fragOffset).toBe(0)
    expect(p0.payload!.length).toBe(1480)
    expect(p1.mf).toBe(false)
    expect(p1.fragOffset).toBe(1480)
    expect(out[0]!.length).toBeLessThanOrEqual(1514)

    const fullReply = new Uint8Array(p0.payload!.length + p1.payload!.length)
    fullReply.set(p0.payload!, 0)
    fullReply.set(p1.payload!, p0.payload!.length)
    expect(fullReply[0]).toBe(0)
    expect(fullReply[1]).toBe(0)
    expect(onesComplementSum(fullReply, 0, fullReply.length)).toBe(0)
    expect(fullReply.length).toBe(2008)
  })

  it('drops inconsistent overlapping fragments whose earlier chunk exceeds final length', () => {
    const stack = new FknNetStack({ backend: noopBackend() })
    const out = attachCapture(stack)

    const lateFrag = buildEthIpv4({
      src: '10.0.2.15',
      dst: '10.0.2.2',
      proto: 1,
      ipId: 88,
      flagsFrag: 0x2000 | (16 >>> 3),
      payload: new Uint8Array(16),
    })
    const conflictingEnd = buildEthIpv4({
      src: '10.0.2.15',
      dst: '10.0.2.2',
      proto: 1,
      ipId: 88,
      flagsFrag: 8 >>> 3,
      payload: new Uint8Array(8),
    })

    stack.send(lateFrag)
    expect(() => stack.send(conflictingEnd)).not.toThrow()
    expect(out.length).toBe(0)
    stack.close()
  })

  it('does not leak reassembly byte accounting when evicting oldest over-cap entries and preserves frag0 TTL', () => {
    const icmpPayloads: Array<{ ttl: number; len: number }> = []
    const stack = new FknNetStack({
      backend: noopBackend(),
      icmp: {
        sendEcho(req, cb) {
          icmpPayloads.push({ ttl: req.ttl, len: req.payload.length })
          cb.onReply({ from: req.dst, id: req.id, seq: req.seq, ttl: 55, payload: req.payload })
        },
      },
      reassemblyTimeoutMs: 60_000,
    })
    const out = attachCapture(stack)

    // Repeat >512 KiB incomplete fragment churn where oldestKey === key with size > 1.
    // This triggers the byte-cap eviction path hundreds of times; any leak permanently blocks reassembly.
    for (let round = 0; round < 380; round++) {
      const id = 1000 + round
      for (let off = 0; off < 10; off++) {
        stack.send(
          buildEthIpv4({
            src: '10.0.2.15',
            dst: '8.8.8.8',
            proto: 1,
            ttl: 64,
            ipId: id,
            flagsFrag: 0x2000 | ((off * 1480) >>> 3),
            payload: new Uint8Array(1480),
          }),
        )
      }
    }

    // Now send an out-of-order 2000-byte ping with frag1 (TTL 10) first and frag0 (TTL 41) second.
    const echo = buildIcmpEcho(0x33, 2, new Uint8Array(2000).fill(0x7e))
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        ttl: 10,
        ipId: 9999,
        flagsFrag: 1480 >>> 3,
        payload: echo.subarray(1480),
      }),
    )
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        ttl: 41,
        ipId: 9999,
        flagsFrag: 0x2000,
        payload: echo.subarray(0, 1480),
      }),
    )

    expect(icmpPayloads).toEqual([{ ttl: 40, len: 2000 }])
    expect(out.length).toBe(2)
    stack.close()
  })

  it('emits ICMP Time Exceeded on reassembly timeout', async () => {
    const stack = new FknNetStack({ backend: noopBackend(), reassemblyTimeoutMs: 25 })
    const out = attachCapture(stack)

    const echo = buildIcmpEcho(9, 1, new Uint8Array(16))
    const frag0 = buildEthIpv4({
      src: '10.0.2.15',
      dst: '8.8.8.8',
      proto: 1,
      ipId: 91,
      flagsFrag: 0x2000,
      payload: echo.subarray(0, 16),
    })
    stack.send(frag0)
    await new Promise((r) => setTimeout(r, 60))

    expect(out.length).toBe(1)
    const pkt = parseFrame(out[0]!)
    expect(pkt.src).toBe('10.0.2.2')
    expect(pkt.dst).toBe('10.0.2.15')
    expect(pkt.proto).toBe(1)
    expect(pkt.payload![0]).toBe(11)
    expect(pkt.payload![1]).toBe(1)
    stack.close()
  })

  it('decrements gateway TTL and emits ICMP Time Exceeded for off-link TTL <= 1', () => {
    const udp = new MockUdpTransport()
    const sentEchoes: number[] = []
    const icmp: IcmpTransport = {
      sendEcho(req) {
        sentEchoes.push(req.ttl)
      },
    }
    const stack = new FknNetStack({ backend: noopBackend(), udp, icmp })
    const out = attachCapture(stack)

    // TTL = 1 off-link UDP fails at gateway 10.0.2.2 without dialing relay.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        ttl: 1,
        payload: buildUdp(40000, 33434, new Uint8Array([1, 2, 3])),
      }),
    )
    expect(udp.sockets.length).toBe(0)
    expect(out.length).toBe(1)
    const errPkt = parseFrame(out[0]!)
    expect(errPkt.src).toBe('10.0.2.2')
    expect(errPkt.proto).toBe(1)
    expect(errPkt.payload![0]).toBe(11)
    expect(errPkt.payload![1]).toBe(0)

    // Incoming ICMP error with TTL = 1 must not generate another ICMP error.
    const nestedErr = new Uint8Array(28)
    nestedErr[0] = 3
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        ttl: 1,
        payload: nestedErr,
      }),
    )
    expect(out.length).toBe(1)

    // TTL = 64 decrements to 63 on outbound NAT/ICMP.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        ttl: 64,
        payload: buildUdp(40001, 5353, new Uint8Array([9])),
      }),
    )
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        ttl: 64,
        payload: buildIcmpEcho(10, 1, new Uint8Array([1])),
      }),
    )
    expect(udp.sockets[0]!.ttls).toEqual([63])
    expect(sentEchoes).toEqual([63])
    stack.close()
  })

  it('routes cone-NAT UDP bidirectionally, maps egress refusal, and enforces LRU + idle GC', async () => {
    const udp = new MockUdpTransport()
    const stack = new FknNetStack({
      backend: noopBackend(),
      udp,
      maxUdpSockets: 2,
      udpIdleTimeoutMs: 60,
    })
    const out = attachCapture(stack)

    // Two destinations from same sport share 1 NAT socket.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '9.9.9.9',
        proto: 17,
        payload: buildUdp(5001, 1000, new Uint8Array([1, 2])),
      }),
    )
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        payload: buildUdp(5001, 2000, new Uint8Array([3, 4])),
      }),
    )
    expect(udp.sockets.length).toBe(1)
    expect(udp.sockets[0]!.sent.map((s) => `${s.address}:${s.port}`)).toEqual(['9.9.9.9:1000', '8.8.8.8:2000'])

    // Deliver inbound reply from peer (with ::ffff: mapped format and large >MTU payload).
    const bigReply = new Uint8Array(1800).fill(0x33)
    udp.sockets[0]!.events.onMessage(bigReply, '::ffff:8.8.8.8', 2000)
    expect(out.length).toBe(2)
    const p0 = parseFrame(out[0]!)
    const p1 = parseFrame(out[1]!)
    expect(p0.src).toBe('8.8.8.8')
    expect(p0.dst).toBe('10.0.2.15')
    expect(p0.proto).toBe(17)
    expect(p1.mf).toBe(false)
    const udpSeg = new Uint8Array(p0.payload!.length + p1.payload!.length)
    udpSeg.set(p0.payload!, 0)
    udpSeg.set(p1.payload!, p0.payload!.length)
    const udv = new DataView(udpSeg.buffer)
    expect(udv.getUint16(0)).toBe(2000)
    expect(udv.getUint16(2)).toBe(5001)
    expect(udpSeg.subarray(8)).toEqual(bigReply)

    // Egress refusal error produces ICMP Destination Unreachable Code 13.
    const prevOut = out.length
    udp.sockets[0]!.events.onError(new Error('webvpn: egress to a non-public address refused'))
    expect(out.length).toBe(prevOut + 1)
    const unreach = parseFrame(out[prevOut]!)
    expect(unreach.src).toBe('10.0.2.2')
    expect(unreach.payload![0]).toBe(3)
    expect(unreach.payload![1]).toBe(13)

    // Open two more source ports: maxUdpSockets=2 evicts LRU socket (sport 5001).
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 17,
        payload: buildUdp(5002, 5353, new Uint8Array([5])),
      }),
    )
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 17,
        payload: buildUdp(5003, 5353, new Uint8Array([6])),
      }),
    )
    expect(udp.sockets[0]!.closed).toBe(true)
    expect(udp.sockets[1]!.closed).toBe(false)
    expect(udp.sockets[2]!.closed).toBe(false)

    // Wait for idle reaper to reclaim 5002 and 5003.
    await new Promise((r) => setTimeout(r, 120))
    expect(udp.sockets[1]!.closed).toBe(true)
    expect(udp.sockets[2]!.closed).toBe(true)
    stack.close()
  })

  it('forwards wire UDP DNS with unpredictable IDs, checks questions/upstreams, and counts fallback once', async () => {
    const udp = new MockUdpTransport()
    const backend = noopBackend({
      lookup: vi.fn(async () => ['203.0.113.10']),
    })
    const log = vi.fn()
    const stack = new FknNetStack({
      backend,
      udp,
      dnsUpstreams: ['1.1.1.1', '8.8.8.8'],
      dnsTimeoutMs: 30,
      log,
    })
    const out = attachCapture(stack)

    // Spy on crypto.getRandomValues to confirm unpredictable ID allocation (not sequential 1, 2, 3).
    const mockIds = [0x9e41, 0x27b8]
    const rngSpy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((arr) => {
      const u16 = arr as Uint16Array
      u16[0] = mockIds.shift() ?? 0x4444
      return arr
    })

    try {
      // Query TXT record (non-A query only works via wire forwarding).
      const q1 = buildDnsQuery(0x1234, 'example.com', 16)
      stack.send(
        buildEthIpv4({
          src: '10.0.2.15',
          dst: '10.0.2.3',
          proto: 17,
          payload: buildUdp(51001, 53, q1),
        }),
      )
      expect(udp.sockets.length).toBe(1)
      expect(stack.stats.dns).toBe(1)
      const sent1 = udp.sockets[0]!.sent[0]!
      expect(sent1.address).toBe('1.1.1.1')
      expect(sent1.port).toBe(53)
      const upstreamTxId = (sent1.payload[0]! << 8) | sent1.payload[1]!
      expect(upstreamTxId).toBe(0x9e41)

      // 1) Spoofed reply from unexpected IP must be ignored.
      const spoofedIp = sent1.payload.slice()
      spoofedIp[2] = 0x81
      udp.sockets[0]!.events.onMessage(spoofedIp, '9.9.9.9', 53)
      expect(out.length).toBe(0)

      // 2) Secondary upstream (8.8.8.8) must be rejected before timeout switches upstreamIdx.
      const prematureSecondary = sent1.payload.slice()
      prematureSecondary[2] = 0x81
      udp.sockets[0]!.events.onMessage(prematureSecondary, '8.8.8.8', 53)
      expect(out.length).toBe(0)

      // 3) Reply with QR=0 (query bit) must be rejected.
      const qrZeroReply = sent1.payload.slice()
      qrZeroReply[2] = 0x01
      udp.sockets[0]!.events.onMessage(qrZeroReply, '1.1.1.1', 53)
      expect(out.length).toBe(0)

      // 4) Reply with mismatched QNAME must be rejected.
      const wrongQname = buildDnsQuery(upstreamTxId, 'evil-cx.com', 16)
      wrongQname[2] = 0x81
      udp.sockets[0]!.events.onMessage(wrongQname, '1.1.1.1', 53)
      expect(out.length).toBe(0)

      // 5) Reply with mismatched QTYPE must be rejected.
      const wrongQtype = buildDnsQuery(upstreamTxId, 'example.com', 1)
      wrongQtype[2] = 0x81
      udp.sockets[0]!.events.onMessage(wrongQtype, '1.1.1.1', 53)
      expect(out.length).toBe(0)

      // 6) Authentic reply with 0x20 mixed-case QNAME restores original TXID and delivers from 10.0.2.3.
      const reply = buildDnsQuery(upstreamTxId, 'ExAmPlE.cOm', 16)
      reply[2] = 0x81
      reply[3] = 0x80
      udp.sockets[0]!.events.onMessage(reply, '1.1.1.1', 53)
      expect(out.length).toBe(1)
      const dnsFrame = parseFrame(out[0]!)
      expect(dnsFrame.src).toBe('10.0.2.3')
      const rxDns = dnsFrame.payload!.subarray(8)
      expect((rxDns[0]! << 8) | rxDns[1]!).toBe(0x1234)

      // Second query tests timeout failover: 1.1.1.1 -> 8.8.8.8 -> backend.lookup(), counting stats.dns once.
      const q2 = buildDnsQuery(0xabcd, 'fallback.test', 1)
      stack.send(
        buildEthIpv4({
          src: '10.0.2.15',
          dst: '10.0.2.3',
          proto: 17,
          payload: buildUdp(51002, 53, q2),
        }),
      )
      await new Promise((r) => setTimeout(r, 45))
      expect(udp.sockets[0]!.sent.at(-1)?.address).toBe('8.8.8.8')
      await new Promise((r) => setTimeout(r, 60))
      expect(backend.lookup).toHaveBeenCalledWith('fallback.test')
      expect(stack.stats.dns).toBe(2)
      expect(out.length).toBe(2)
    } finally {
      rngSpy.mockRestore()
      stack.close()
    }
  })

  it('answers SERVFAIL, not an empty NOERROR, when the DNS forward fails for a type only upstream can answer', () => {
    vi.useFakeTimers()
    const udp = new MockUdpTransport()
    const backend = noopBackend()
    const stack = new FknNetStack({ backend, udp, dnsUpstreams: ['1.1.1.1', '8.8.8.8'], dnsTimeoutMs: 20 })
    const out = attachCapture(stack)
    const ask = (txid: number, qtype: number) =>
      stack.send(
        buildEthIpv4({
          src: '10.0.2.15',
          dst: '10.0.2.3',
          proto: 17,
          payload: buildUdp(51003, 53, buildDnsQuery(txid, 'example.com', qtype)),
        }),
      )
    const lastReply = () => {
      const dns = parseFrame(out.at(-1)!).payload!.subarray(8)
      return {
        txid: (dns[0]! << 8) | dns[1]!,
        qr: (dns[2]! & 0x80) !== 0,
        rcode: dns[3]! & 0x0f,
        ancount: (dns[6]! << 8) | dns[7]!,
      }
    }

    try {
      ask(0x1111, 16)
      vi.advanceTimersByTime(19)
      expect(udp.sockets[0]!.sent.map((s) => s.address)).toEqual(['1.1.1.1'])
      vi.advanceTimersByTime(1)
      expect(udp.sockets[0]!.sent.map((s) => s.address)).toEqual(['1.1.1.1', '8.8.8.8'])
      expect(out.length).toBe(0)
      vi.advanceTimersByTime(20)
      expect(out.length).toBe(1)
      expect(lastReply()).toEqual({ txid: 0x1111, qr: true, rcode: 2, ancount: 0 })

      ask(0x2222, 15)
      udp.sockets[0]!.events.onError(new Error('WebVPN session closed'))
      expect(out.length).toBe(2)
      expect(lastReply()).toEqual({ txid: 0x2222, qr: true, rcode: 2, ancount: 0 })

      // AAAA keeps the empty answer: musl's getaddrinfo fails outright when either A or AAAA is SERVFAIL.
      ask(0x3333, 28)
      udp.sockets[1]!.events.onError(new Error('WebVPN session closed'))
      expect(out.length).toBe(3)
      expect(lastReply()).toEqual({ txid: 0x3333, qr: true, rcode: 0, ancount: 0 })
      expect(backend.lookup).not.toHaveBeenCalled()
      expect(stack.stats.dns).toBe(3)
    } finally {
      stack.close()
      vi.useRealTimers()
    }
  })

  it('cleans up cleanly if udpTransport.createSocket throws synchronously', () => {
    let shouldThrow = true
    const mock = new MockUdpTransport()
    const udp: UdpTransport = {
      createSocket(ev) {
        if (shouldThrow) throw new Error('UDP socket ceiling reached')
        return mock.createSocket(ev)
      },
      close: () => mock.close(),
    }
    const log = vi.fn()
    const stack = new FknNetStack({ backend: noopBackend(), udp, log })

    expect(() =>
      stack.send(
        buildEthIpv4({
          src: '10.0.2.15',
          dst: '8.8.8.8',
          proto: 17,
          payload: buildUdp(44444, 5353, new Uint8Array([1, 2])),
        }),
      ),
    ).not.toThrow()
    expect(log).toHaveBeenCalledWith('[net] udp :44444: UDP socket ceiling reached')

    shouldThrow = false
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        payload: buildUdp(44444, 5353, new Uint8Array([3, 4])),
      }),
    )
    expect(mock.sockets.length).toBe(1)
    expect(mock.sockets[0]!.sent.length).toBe(1)
    stack.close()
  })

  it('supports pluggable IcmpTransport, type 3 code 13 fallback, unknown proto, and TCP DNS sentinel', () => {
    const fallbackStack = new FknNetStack({ backend: noopBackend() })
    const out1 = attachCapture(fallbackStack)
    expect(fallbackStack.backendHost(ip4('10.0.2.3'))).toBe(DNS_TCP_SENTINEL)

    // Without IcmpTransport, off-link echo returns ICMP Destination Unreachable Code 13.
    fallbackStack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        payload: buildIcmpEcho(5, 1, new Uint8Array([0xaa])),
      }),
    )
    expect(out1.length).toBe(1)
    expect(parseFrame(out1[0]!).payload![0]).toBe(3)
    expect(parseFrame(out1[0]!).payload![1]).toBe(13)

    // Unknown protocol (47 = GRE) returns Protocol Unreachable (type 3, code 2).
    fallbackStack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 47,
        payload: new Uint8Array(8),
      }),
    )
    expect(out1.length).toBe(2)
    expect(parseFrame(out1[1]!).payload![0]).toBe(3)
    expect(parseFrame(out1[1]!).payload![1]).toBe(2)
    fallbackStack.close()

    // With IcmpTransport, replies and ICMP errors propagate accurately.
    const icmp: IcmpTransport = {
      sendEcho(req, cb) {
        if (req.seq === 1) {
          const reply: IcmpReply = {
            from: req.dst,
            id: req.id,
            seq: req.seq,
            ttl: 57,
            payload: req.payload,
          }
          cb.onReply(reply)
        } else {
          const notice: IcmpErrorNotice = {
            from: '198.51.100.1',
            type: 3,
            code: 4,
            mtu: 1400,
          }
          cb.onError(notice)
        }
      },
      close: vi.fn(),
    }
    const icmpStack = new FknNetStack({ backend: noopBackend(), icmp })
    const out2 = attachCapture(icmpStack)

    icmpStack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        payload: buildIcmpEcho(42, 1, new Uint8Array([1, 2, 3, 4])),
      }),
    )
    const r0 = parseFrame(out2[0]!)
    expect(r0.src).toBe('8.8.8.8')
    expect(r0.ttl).toBe(57)
    expect(r0.payload![0]).toBe(0)

    icmpStack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 1,
        payload: buildIcmpEcho(42, 2, new Uint8Array(8)),
      }),
    )
    const r1 = parseFrame(out2[1]!)
    expect(r1.src).toBe('198.51.100.1')
    expect(r1.payload![0]).toBe(3)
    expect(r1.payload![1]).toBe(4)
    expect(new DataView(r1.payload!.buffer, r1.payload!.byteOffset, r1.payload!.byteLength).getUint16(6)).toBe(1400)

    icmpStack.close()
    expect(icmp.close).toHaveBeenCalledTimes(1)
  })

  it('computes RFC 1624 incremental checksums accurately across UDP 0x0000 and 0->0xffff cases', () => {
    expect(updateChecksum32(0, ip4('10.0.2.15'), ip4('198.18.0.2'), true)).toBe(0)
    expect(updateChecksum32(0xffff, ip4('10.0.2.15'), ip4('10.0.2.15'), true)).toBe(0xffff)

    const payload = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55])
    const guestUdp = buildUdpWithChecksum('10.0.2.15', 40000, '8.8.8.8', 33434, payload)
    const directTunnelUdp = buildUdpWithChecksum('198.18.0.2', 40000, '8.8.8.8', 33434, payload)
    const oldCsum = new DataView(guestUdp.buffer).getUint16(6)
    const expectedCsum = new DataView(directTunnelUdp.buffer).getUint16(6)
    expect(updateChecksum32(oldCsum, ip4('10.0.2.15'), ip4('198.18.0.2'), true)).toBe(expectedCsum)

    // When incremental checksum computes 0x0000 on UDP, RFC 768 requires encoding 0xffff; TCP keeps 0x0000.
    expect(updateChecksum32(0x0001, ip4('0.0.0.1'), ip4('0.0.0.2'), true)).toBe(0xffff)
    expect(updateChecksum32(0x0001, ip4('0.0.0.1'), ip4('0.0.0.2'), false)).toBe(0)
  })

  it('rewrites outbound/inbound IPv4 packets lazily across IP tunnel including MTU fragmentation and PMTU DF=1', async () => {
    const t0 = makeMockIpTunnel('198.18.0.2', 1280)
    const openTunnel = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10))
      return t0.handle
    })

    const stack = new FknNetStack({
      backend: noopBackend(),
      udp: new MockUdpTransport(),
      ipTunnel: { openTunnel },
    })
    const out = attachCapture(stack)

    // Construction, TCP, and normal ttl=64 UDP never open the IP tunnel.
    expect(openTunnel).not.toHaveBeenCalled()
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'idle', ipv4: null, mtu: null, blockedReason: null })
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        ttl: 64,
        payload: buildUdpWithChecksum('10.0.2.15', 5555, '8.8.8.8', 5353, new Uint8Array([1, 2])),
      }),
    )
    expect(openTunnel).not.toHaveBeenCalled()

    // Queues two off-link ICMP packets (first queued, second added) while openTunnel resolves, including a >1280 DF=0 ping.
    const smallEcho = buildIcmpEcho(0x11, 1, new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 1,
        ttl: 64,
        ipId: 101,
        payload: smallEcho,
      }),
    )
    expect(openTunnel).toHaveBeenCalledTimes(1)
    expect(stack.getIpTunnelStatus().state).toBe('opening')

    const bigEcho = buildIcmpEcho(0x11, 2, new Uint8Array(1400).fill(0x55))
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 1,
        ttl: 64,
        ipId: 102,
        payload: bigEcho,
      }),
    )

    await new Promise((r) => setTimeout(r, 30))
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'open', ipv4: '198.18.0.2', mtu: 1280, blockedReason: null })
    expect(t0.sent.length).toBe(3)

    const s0 = parseRawIpv4(t0.sent[0]!)
    expect(s0.src).toBe('198.18.0.2')
    expect(s0.dst).toBe('1.1.1.1')
    expect(s0.ttl).toBe(63)
    expect(s0.hdrCsumValid).toBe(true)

    // Big ping was fragmented into <= 1280 byte IPv4 fragments.
    const f0 = parseRawIpv4(t0.sent[1]!)
    const f1 = parseRawIpv4(t0.sent[2]!)
    expect(f0.hdrCsumValid && f1.hdrCsumValid).toBe(true)
    expect(t0.sent[1]!.length).toBeLessThanOrEqual(1280)
    expect(t0.sent[2]!.length).toBeLessThanOrEqual(1280)
    expect(f0.mf).toBe(true)
    expect(f0.fragOffset).toBe(0)
    expect(f1.mf).toBe(false)
    expect(f1.fragOffset).toBe(f0.payload.length)
    const combinedEcho = new Uint8Array(f0.payload.length + f1.payload.length)
    combinedEcho.set(f0.payload, 0)
    combinedEcho.set(f1.payload, f0.payload.length)
    expect(combinedEcho).toEqual(bigEcho)

    // Inbound ICMP Echo Reply from tunnel rewrites dst back to 10.0.2.15.
    const replyPkt = rewriteOutboundIpv4(
      buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.2', proto: 1, ttl: 58, payload: smallEcho }).subarray(14),
      58,
      ip4('1.1.1.1'),
      1500,
    )
    expect(replyPkt?.kind).toBe('packets')
    if (replyPkt?.kind === 'packets') {
      replyPkt.packets[0]![20] = 0
      const rxDv = new DataView(replyPkt.packets[0]!.buffer)
      rxDv.setUint16(22, 0)
      rxDv.setUint16(22, onesComplementSum(replyPkt.packets[0]!, 20, replyPkt.packets[0]!.length - 20))
      t0.deliver(replyPkt.packets[0]!)
    }

    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(1)
    const rxFrame = parseFrame(out[0]!)
    expect(rxFrame.src).toBe('1.1.1.1')
    expect(rxFrame.dst).toBe('10.0.2.15')
    expect(rxFrame.ttl).toBe(58)
    expect(rxFrame.hdrCsumValid).toBe(true)
    expect(rxFrame.payload![0]).toBe(0)

    // Fragmented inbound ICMP Echo Reply passes through to guest for Linux reassembly.
    const rxBig = new Uint8Array(bigEcho)
    rxBig[0] = 0
    new DataView(rxBig.buffer).setUint16(2, 0)
    new DataView(rxBig.buffer).setUint16(2, onesComplementSum(rxBig, 0, rxBig.length))
    const rxFragRes = rewriteOutboundIpv4(
      buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.2', proto: 1, ttl: 57, ipId: 500, payload: rxBig }).subarray(14),
      57,
      ip4('1.1.1.1'),
      1280,
    )
    if (rxFragRes?.kind === 'packets') {
      t0.deliver(rxFragRes.packets[0]!)
      t0.deliver(rxFragRes.packets[1]!)
    }
    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(3)
    expect(parseFrame(out[1]!).mf).toBe(true)
    expect(parseFrame(out[2]!).dst).toBe('10.0.2.15')
    expect(parseFrame(out[2]!).mf).toBe(false)

    // DF=1 packet larger than tunnel.mtu=1280 gets local ICMP Fragmentation Needed (type 3, code 4, mtu=1280).
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 1,
        ttl: 64,
        ipId: 103,
        flagsFrag: 0x4000,
        payload: bigEcho,
      }),
    )
    expect(t0.sent.length).toBe(3)
    expect(out.length).toBe(4)
    const pmtu = parseFrame(out[3]!)
    expect(pmtu.src).toBe('10.0.2.2')
    expect(pmtu.payload![0]).toBe(3)
    expect(pmtu.payload![1]).toBe(4)
    expect(new DataView(pmtu.payload!.buffer, pmtu.payload!.byteOffset, pmtu.payload!.byteLength).getUint16(6)).toBe(1280)

    stack.close()
    expect(t0.isClosed()).toBe(true)
  })

  it('routes low-TTL traceroute UDP and arbitrary raw IP protocols through IP tunnel and rewrites ICMP error quotes', async () => {
    const t0 = makeMockIpTunnel('198.18.0.2', 1500)
    const udpNat = new MockUdpTransport()
    const stack = new FknNetStack({
      backend: noopBackend(),
      udp: udpNat,
      ipTunnel: { openTunnel: async () => t0.handle },
    })
    const out = attachCapture(stack)

    // Send low-TTL UDP probe (traceroute ttl=2 -> outbound ttl=1) and arbitrary protocol 47 (GRE).
    const probeUdp = buildUdpWithChecksum('10.0.2.15', 45001, '1.1.1.1', 33435, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]))
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 17,
        ttl: 2,
        ipId: 201,
        payload: probeUdp,
      }),
    )
    expect(udpNat.sockets.length).toBe(0)

    await new Promise((r) => setTimeout(r, 15))
    expect(t0.sent.length).toBe(1)
    const sentProbe = t0.sent[0]!
    const parsedProbe = parseRawIpv4(sentProbe)
    expect(parsedProbe.src).toBe('198.18.0.2')
    expect(parsedProbe.ttl).toBe(1)
    expect(parsedProbe.proto).toBe(17)
    expect(parsedProbe.hdrCsumValid).toBe(true)
    const sentUdp = parsedProbe.payload
    expect(new DataView(sentUdp.buffer, sentUdp.byteOffset, sentUdp.byteLength).getUint16(6)).toBe(
      new DataView(buildUdpWithChecksum('198.18.0.2', 45001, '1.1.1.1', 33435, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])).buffer).getUint16(6),
    )

    // Simulate router 152.233.49.61 returning ICMP Time Exceeded (11/0) quoting sentProbe header + 8 UDP bytes.
    const quote = sentProbe.subarray(0, 28)
    const icmpErr = new Uint8Array(8 + quote.length)
    icmpErr[0] = 11
    icmpErr[1] = 0
    icmpErr.set(quote, 8)
    new DataView(icmpErr.buffer).setUint16(2, onesComplementSum(icmpErr, 0, icmpErr.length))
    const errIp = buildEthIpv4({
      src: '152.233.49.61',
      dst: '198.18.0.2',
      proto: 1,
      ttl: 250,
      payload: icmpErr,
    }).subarray(14)
    t0.deliver(errIp)

    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(1)
    const deliveredErr = parseFrame(out[0]!)
    expect(deliveredErr.src).toBe('152.233.49.61')
    expect(deliveredErr.dst).toBe('10.0.2.15')
    expect(deliveredErr.hdrCsumValid).toBe(true)
    expect(deliveredErr.payload![0]).toBe(11)
    expect(onesComplementSum(deliveredErr.payload!, 0, deliveredErr.payload!.length)).toBe(0)
    const quotedBack = parseRawIpv4(deliveredErr.payload!.subarray(8))
    expect(quotedBack.src).toBe('10.0.2.15')
    expect(quotedBack.dst).toBe('1.1.1.1')
    expect(quotedBack.hdrCsumValid).toBe(true)
    expect(new DataView(quotedBack.payload.buffer, quotedBack.payload.byteOffset, quotedBack.payload.byteLength).getUint16(6)).toBe(
      new DataView(probeUdp.buffer).getUint16(6),
    )

    // Active UDP sport 45001 accepts direct UDP reply, while unsolicited port 55555, TCP, proto 50, and inbound Echo Request are dropped.
    const validUdpReply = buildEthIpv4({
      src: '1.1.1.1',
      dst: '198.18.0.2',
      proto: 17,
      ttl: 57,
      payload: buildUdpWithChecksum('1.1.1.1', 33435, '198.18.0.2', 45001, new Uint8Array([1])),
    }).subarray(14)
    const unsolicitedUdp = buildEthIpv4({
      src: '1.1.1.1',
      dst: '198.18.0.2',
      proto: 17,
      ttl: 57,
      payload: buildUdpWithChecksum('1.1.1.1', 9999, '198.18.0.2', 55555, new Uint8Array([1])),
    }).subarray(14)
    const unsolicitedTcp = buildEthIpv4({
      src: '1.1.1.1',
      dst: '198.18.0.2',
      proto: 6,
      ttl: 57,
      payload: new Uint8Array(20),
    }).subarray(14)
    const unsolicitedEcho = buildEthIpv4({
      src: '1.1.1.1',
      dst: '198.18.0.2',
      proto: 1,
      ttl: 57,
      payload: buildIcmpEcho(1, 1, new Uint8Array([9])),
    }).subarray(14)
    const unsolicitedEsp = buildEthIpv4({
      src: '1.1.1.1',
      dst: '198.18.0.2',
      proto: 50,
      ttl: 57,
      payload: new Uint8Array(8),
    }).subarray(14)

    t0.deliver(unsolicitedUdp)
    t0.deliver(unsolicitedTcp)
    t0.deliver(unsolicitedEcho)
    t0.deliver(unsolicitedEsp)
    t0.deliver(validUdpReply)
    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(2)
    expect(parseFrame(out[1]!).proto).toBe(17)

    // Protocol 47 (GRE) transmits and permits inbound proto 47 replies.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 47,
        ttl: 64,
        payload: new Uint8Array([0, 0, 0x08, 0x00, 1, 2, 3, 4]),
      }),
    )
    expect(t0.sent.length).toBe(2)
    expect(t0.sent[1]![9]).toBe(47)
    t0.deliver(
      buildEthIpv4({
        src: '1.1.1.1',
        dst: '198.18.0.2',
        proto: 47,
        ttl: 57,
        payload: new Uint8Array([0, 0, 0x08, 0x00, 5, 6, 7, 8]),
      }).subarray(14),
    )
    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(3)
    expect(parseFrame(out[2]!).proto).toBe(47)

    // Direct test of rewriteInboundIpv4 rejecting non-matching tunnelIp.
    expect(rewriteInboundIpv4(validUdpReply, ip4('198.18.0.99'), ip4('10.0.2.15'))).toBeNull()
    stack.close()
  })

  it('handles signed-out/capacity/unavailable/denied error codes, proactive idle close rotation, and leak prevention', async () => {
    const failWith = (code: IpTunnelErrorCode) => Object.assign(new Error(`tunnel ${code}`), { code })

    let mode: 'signed-out' | 'capacity' | 'unavailable' | 'denied' | 'open' = 'signed-out'
    let nextIp = 2
    const handles: Array<ReturnType<typeof makeMockIpTunnel>> = []
    const openTunnel = vi.fn(async () => {
      if (mode !== 'open') throw failWith(mode)
      const h = makeMockIpTunnel(`198.18.0.${nextIp++}`, 1500)
      handles.push(h)
      return h.handle
    })

    const udpNat = new MockUdpTransport()
    const stack = new FknNetStack({
      backend: noopBackend(),
      udp: udpNat,
      ipTunnel: { openTunnel },
      ipIdleTimeoutMs: 40,
      ipSignedOutRetryMs: 500,
      ipCapacityRetryMs: 40,
      ipUnavailableBaseRetryMs: 25,
      ipUnavailableMaxRetryMs: 80,
    })
    const out = attachCapture(stack)

    // 1) signed-out falls back cleanly for ICMP (type 3 code 13), low-TTL UDP (UdpNat), and GRE (type 3 code 2).
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 1, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(openTunnel).toHaveBeenCalledTimes(1)
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'blocked', ipv4: null, mtu: null, blockedReason: 'signed-out' })
    expect(parseFrame(out[0]!).payload![0]).toBe(3)
    expect(parseFrame(out[0]!).payload![1]).toBe(13)

    // Cooldown suppresses repeated openTunnel calls while still signed-out, and falls back immediately.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        ttl: 2,
        payload: buildUdp(40010, 33434, new Uint8Array([7])),
      }),
    )
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 47, payload: new Uint8Array(8) }))
    expect(openTunnel).toHaveBeenCalledTimes(1)
    expect(udpNat.sockets.length).toBe(1)
    expect(parseFrame(out[1]!).payload![0]).toBe(3)
    expect(parseFrame(out[1]!).payload![1]).toBe(2)

    // 2) onAccountChanged(true) clears signed-out cooldown at once, then capacity blocks for cooldown (M2: not bypassed by sign-in).
    mode = 'capacity'
    stack.onAccountChanged(true)
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'idle', ipv4: null, mtu: null, blockedReason: null })
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 2, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(openTunnel).toHaveBeenCalledTimes(2)
    expect(stack.getIpTunnelStatus().blockedReason).toBe('capacity')
    stack.onAccountChanged(true)
    expect(stack.getIpTunnelStatus().blockedReason).toBe('capacity')

    // 3) After capacity cooldown expires, unavailable applies exponential backoff (25ms -> 50ms) and resets on open.
    await new Promise((r) => setTimeout(r, 45))
    mode = 'unavailable'
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 3, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 10))
    expect(openTunnel).toHaveBeenCalledTimes(3)
    expect(stack.getIpTunnelStatus().blockedReason).toBe('unavailable')
    stack.onAccountChanged(true)
    expect(stack.getIpTunnelStatus().blockedReason).toBe('unavailable')
    await new Promise((r) => setTimeout(r, 30))
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 4, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(openTunnel).toHaveBeenCalledTimes(4)
    // Immediate retry inside 50ms second backoff window stays suppressed.
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 5, new Uint8Array([1])) }))
    expect(openTunnel).toHaveBeenCalledTimes(4)

    await new Promise((r) => setTimeout(r, 55))
    mode = 'open'
    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 6, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(openTunnel).toHaveBeenCalledTimes(5)
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'open', ipv4: '198.18.0.2', mtu: 1500, blockedReason: null })

    // 4) Local idle timer closes active tunnel after 40ms with no backoff; next ping gets 198.18.0.3.
    await new Promise((r) => setTimeout(r, 60))
    expect(handles[0]!.isClosed()).toBe(true)
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'idle', ipv4: null, mtu: null, blockedReason: null })

    stack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 7, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(stack.getIpTunnelStatus()).toEqual({ state: 'open', ipv4: '198.18.0.3', mtu: 1500, blockedReason: null })

    // 5) Remote relay close with reason 'unavailable' closes active handle cleanly.
    await handles[1]!.endFromRelay('unavailable')
    await new Promise((r) => setTimeout(r, 10))
    expect(stack.getIpTunnelStatus().blockedReason).toBe('unavailable')

    // 6) 'denied' stays sticky across both onAccountChanged(false) and onAccountChanged(true) (M1).
    const sDenied = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: async () => {
          throw failWith('denied')
        },
      },
    })
    attachCapture(sDenied)
    sDenied.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(1, 1, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    sDenied.onAccountChanged(false)
    expect(sDenied.getIpTunnelStatus()).toEqual({ state: 'blocked', ipv4: null, mtu: null, blockedReason: 'denied' })
    sDenied.onAccountChanged(true)
    expect(sDenied.getIpTunnelStatus()).toEqual({ state: 'blocked', ipv4: null, mtu: null, blockedReason: 'denied' })
    sDenied.close()

    // 7) Close and sign-out during pending openTunnel() both close the late-resolving tunnel immediately (M6).
    let lateHandle!: ReturnType<typeof makeMockIpTunnel>
    let resolveLate!: (h: IpTunnelHandle) => void
    const lateStack = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: () =>
          new Promise<IpTunnelHandle>((resolve) => {
            resolveLate = resolve
          }),
      },
    })
    attachCapture(lateStack)
    lateStack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(2, 1, new Uint8Array([1])) }))
    lateStack.onAccountChanged(false)
    lateHandle = makeMockIpTunnel('198.18.0.99', 1500)
    resolveLate(lateHandle.handle)
    await new Promise((r) => setTimeout(r, 15))
    expect(lateHandle.isClosed()).toBe(true)
    lateStack.close()

    let resolveCloseRace!: (h: IpTunnelHandle) => void
    const closeRaceStack = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: () =>
          new Promise<IpTunnelHandle>((resolve) => {
            resolveCloseRace = resolve
          }),
      },
    })
    attachCapture(closeRaceStack)
    closeRaceStack.send(buildEthIpv4({ src: '10.0.2.15', dst: '8.8.8.8', proto: 1, payload: buildIcmpEcho(2, 2, new Uint8Array([2])) }))
    closeRaceStack.close()
    const lateCloseHandle = makeMockIpTunnel('198.18.0.100', 1500)
    resolveCloseRace(lateCloseHandle.handle)
    await new Promise((r) => setTimeout(r, 15))
    expect(lateCloseHandle.isClosed()).toBe(true)

    stack.close()
  })

  it('keeps valid ICMP checksum on fragmented (mf=true) inbound ICMP error packets (B1 regression)', () => {
    const quotePayload = new Uint8Array(40)
    for (let i = 0; i < quotePayload.length; i++) quotePayload[i] = (i * 13 + 7) & 0xff
    const quotedUdp = buildUdpWithChecksum('198.18.0.2', 41234, '1.1.1.1', 33435, quotePayload)
    const quotedIp = buildEthIpv4({
      src: '198.18.0.2',
      dst: '1.1.1.1',
      proto: 17,
      ttl: 1,
      payload: quotedUdp,
    }).subarray(14)

    const fullIcmpErr = new Uint8Array(8 + quotedIp.length)
    fullIcmpErr[0] = 11
    fullIcmpErr[1] = 0
    fullIcmpErr.set(quotedIp, 8)
    new DataView(fullIcmpErr.buffer).setUint16(2, onesComplementSum(fullIcmpErr, 0, fullIcmpErr.length))

    // Fragment into frag0 (MF=1, first 40 bytes of ICMP error) and frag1 (MF=0, remaining bytes).
    const frag0Raw = buildEthIpv4({
      src: '198.18.0.1',
      dst: '198.18.0.2',
      proto: 1,
      ipId: 700,
      flagsFrag: 0x2000 | 0,
      payload: fullIcmpErr.subarray(0, 40),
    }).subarray(14)
    const frag1Raw = buildEthIpv4({
      src: '198.18.0.1',
      dst: '198.18.0.2',
      proto: 1,
      ipId: 700,
      flagsFrag: 40 >>> 3,
      payload: fullIcmpErr.subarray(40),
    }).subarray(14)

    const out0 = rewriteInboundIpv4(frag0Raw, ip4('198.18.0.2'), ip4('10.0.2.15'))
    const out1 = rewriteInboundIpv4(frag1Raw, ip4('198.18.0.2'), ip4('10.0.2.15'))
    expect(out0).not.toBeNull()
    expect(out1).not.toBeNull()

    const reassembledIcmp = new Uint8Array(fullIcmpErr.length)
    reassembledIcmp.set(out0!.subarray(20), 0)
    reassembledIcmp.set(out1!.subarray(20), 40)
    expect(onesComplementSum(reassembledIcmp, 0, reassembledIcmp.length)).toBe(0)
  })

  it('enforces inbound ICMP allowlist + echo ID match, rejects spoofed sources, and handles queue/option/sync-throw edges (I1, M6)', async () => {
    const t0 = makeMockIpTunnel('198.18.0.2', 1500)
    const stack = new FknNetStack({
      backend: noopBackend(),
      udp: new MockUdpTransport(),
      ipTunnel: { openTunnel: async () => t0.handle },
    })
    const out = attachCapture(stack)

    // Send outbound Echo Request with id=0x4242.
    stack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '1.1.1.1',
        proto: 1,
        payload: buildIcmpEcho(0x4242, 1, new Uint8Array([1, 2, 3, 4])),
      }),
    )
    await new Promise((r) => setTimeout(r, 15))
    expect(t0.sent.length).toBe(1)

    // Unsolicited ICMP Timestamp Request (type 13) and Echo Reply with mismatched id must be dropped.
    const timestampReq = new Uint8Array(20)
    timestampReq[0] = 13
    new DataView(timestampReq.buffer).setUint16(2, onesComplementSum(timestampReq, 0, timestampReq.length))
    t0.deliver(buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.2', proto: 1, payload: timestampReq }).subarray(14))

    const wrongIdReply = buildIcmpEcho(0x9999, 1, new Uint8Array([1, 2]))
    wrongIdReply[0] = 0
    new DataView(wrongIdReply.buffer).setUint16(2, 0)
    new DataView(wrongIdReply.buffer).setUint16(2, onesComplementSum(wrongIdReply, 0, wrongIdReply.length))
    t0.deliver(buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.2', proto: 1, payload: wrongIdReply }).subarray(14))

    // Stray ICMP non-zero fragment without frag0 must be dropped.
    t0.deliver(
      buildEthIpv4({
        src: '1.1.1.1',
        dst: '198.18.0.2',
        proto: 1,
        ipId: 912,
        flagsFrag: 16 >>> 3,
        payload: new Uint8Array(16),
      }).subarray(14),
    )

    // Spoofed sources (10.0.2.5, 127.0.0.1) and wrong dst (198.18.0.99) must be dropped by handleInboundIpPacket.
    const goodEcho = buildIcmpEcho(0x4242, 1, new Uint8Array([1, 2, 3, 4]))
    goodEcho[0] = 0
    new DataView(goodEcho.buffer).setUint16(2, 0)
    new DataView(goodEcho.buffer).setUint16(2, onesComplementSum(goodEcho, 0, goodEcho.length))
    t0.deliver(buildEthIpv4({ src: '10.0.2.5', dst: '198.18.0.2', proto: 1, payload: goodEcho }).subarray(14))
    t0.deliver(buildEthIpv4({ src: '127.0.0.1', dst: '198.18.0.2', proto: 1, payload: goodEcho }).subarray(14))
    t0.deliver(buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.99', proto: 1, payload: goodEcho }).subarray(14))

    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(0)

    // Matching Echo Reply id=0x4242 passes.
    t0.deliver(buildEthIpv4({ src: '1.1.1.1', dst: '198.18.0.2', proto: 1, payload: goodEcho }).subarray(14))
    await new Promise((r) => setTimeout(r, 15))
    expect(out.length).toBe(1)
    expect(parseFrame(out[0]!).payload![0]).toBe(0)
    stack.close()

    // Copy IPv4 options (0x83 strict/loose copy bit) onto subsequent fragments, stripping non-copy options (0x44).
    const pktWithOpts = new Uint8Array(32 + 24)
    pktWithOpts[0] = 0x48
    const odv = new DataView(pktWithOpts.buffer)
    odv.setUint16(2, pktWithOpts.length)
    odv.setUint16(4, 321)
    pktWithOpts[8] = 64
    pktWithOpts[9] = 1
    odv.setUint32(12, ip4('10.0.2.15'))
    odv.setUint32(16, ip4('1.1.1.1'))
    // Option A: type 0x82 (copied bit set), len 3; Option B: type 0x44 (not copied), len 4; plus NOP/EOOL padding.
    pktWithOpts.set([0x82, 3, 0xaa, 0x44, 4, 0x11, 0x22, 1, 0, 0, 0, 0], 20)
    pktWithOpts.set(buildIcmpEcho(1, 1, new Uint8Array(16).fill(0x5a)), 32)
    const fragRes = rewriteOutboundIpv4(pktWithOpts, 63, ip4('198.18.0.2'), 48)
    expect(fragRes?.kind).toBe('packets')
    if (fragRes?.kind === 'packets') {
      expect(fragRes.packets.length).toBeGreaterThan(1)
      expect((fragRes.packets[0]![0]! & 0x0f) * 4).toBe(32)
      expect((fragRes.packets[1]![0]! & 0x0f) * 4).toBe(24)
      expect(fragRes.packets[1]!.subarray(20, 24)).toEqual(new Uint8Array([0x82, 3, 0xaa, 0]))
    }

    // Pending pre-open IP queue caps at 64 packets and synchronous openTunnel throws trigger fallback.
    const tCap = makeMockIpTunnel('198.18.0.5', 1500)
    let resolveCap!: (h: IpTunnelHandle) => void
    const capStack = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: () =>
          new Promise<IpTunnelHandle>((resolve) => {
            resolveCap = resolve
          }),
      },
    })
    attachCapture(capStack)
    for (let seq = 0; seq < 70; seq++) {
      capStack.send(buildEthIpv4({ src: '10.0.2.15', dst: '1.1.1.1', proto: 1, payload: buildIcmpEcho(7, seq, new Uint8Array([1])) }))
    }
    resolveCap(tCap.handle)
    await new Promise((r) => setTimeout(r, 15))
    expect(tCap.sent.length).toBe(64)
    expect(new DataView(tCap.sent[0]!.buffer).getUint16(26)).toBe(6)
    expect(new DataView(tCap.sent[63]!.buffer).getUint16(26)).toBe(69)
    capStack.close()

    // Byte cap (256 KiB): 20 unfragmented 16,412-byte packets retain only the newest 15 (<= 262,144 bytes).
    const tByteCap = makeMockIpTunnel('198.18.0.6', 1500)
    let resolveByteCap!: (h: IpTunnelHandle) => void
    const byteCapStack = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: () =>
          new Promise<IpTunnelHandle>((resolve) => {
            resolveByteCap = resolve
          }),
      },
    })
    attachCapture(byteCapStack)
    for (let seq = 0; seq < 20; seq++) {
      byteCapStack.send(
        buildEthIpv4({
          src: '10.0.2.15',
          dst: '1.1.1.1',
          proto: 1,
          ipId: 500 + seq,
          payload: buildIcmpEcho(9, seq, new Uint8Array(16384)),
        }),
      )
    }
    resolveByteCap(tByteCap.handle)
    await new Promise((r) => setTimeout(r, 15))
    const sentIpIds = new Set(tByteCap.sent.map((pkt) => (pkt[4]! << 8) | pkt[5]!))
    expect(sentIpIds.size).toBe(15)
    expect(sentIpIds.has(500)).toBe(false)
    expect(sentIpIds.has(519)).toBe(true)
    byteCapStack.close()

    // M5: without UdpTransport, Port Unreachable for off-link UDP originates from dst (preserving hop IP).
    const noUdpStack = new FknNetStack({ backend: noopBackend() })
    const noUdpOut = attachCapture(noUdpStack)
    noUdpStack.send(
      buildEthIpv4({
        src: '10.0.2.15',
        dst: '8.8.8.8',
        proto: 17,
        ttl: 64,
        payload: buildUdp(40100, 33434, new Uint8Array([1])),
      }),
    )
    expect(noUdpOut.length).toBe(1)
    expect(parseFrame(noUdpOut[0]!).src).toBe('8.8.8.8')
    expect(parseFrame(noUdpOut[0]!).payload![1]).toBe(3)
    noUdpStack.close()

    const syncThrowStack = new FknNetStack({
      backend: noopBackend(),
      ipTunnel: {
        openTunnel: () => {
          throw Object.assign(new Error('sync signed-out'), { code: 'signed-out' })
        },
      },
    })
    const syncOut = attachCapture(syncThrowStack)
    syncThrowStack.send(buildEthIpv4({ src: '10.0.2.15', dst: '1.1.1.1', proto: 1, payload: buildIcmpEcho(8, 1, new Uint8Array([1])) }))
    await new Promise((r) => setTimeout(r, 15))
    expect(syncThrowStack.getIpTunnelStatus().blockedReason).toBe('signed-out')
    expect(syncOut.length).toBe(1)
    expect(parseFrame(syncOut[0]!).payload![0]).toBe(3)
    expect(parseFrame(syncOut[0]!).payload![1]).toBe(13)
    syncThrowStack.close()
  })

  it('explicitly advertises MTU 1500 via DHCP Option 26 by default', () => {
    const stack = new FknNetStack({ backend: noopBackend() })
    const out = attachCapture(stack)

    stack.send(
      buildEthIpv4({
        src: '0.0.0.0',
        dst: '255.255.255.255',
        proto: 17,
        payload: buildUdp(68, 67, buildDhcpDiscover()),
      }),
    )
    expect(out.length).toBe(1)
    const udpPayload = parseFrame(out[0]!).payload!.subarray(8)
    let foundMtu: number | null = null
    for (let i = 240; i < udpPayload.length && udpPayload[i] !== 255; ) {
      if (udpPayload[i] === 0) {
        i += 1
        continue
      }
      const len = udpPayload[i + 1]!
      if (udpPayload[i] === 26 && len === 2) {
        foundMtu = (udpPayload[i + 2]! << 8) | udpPayload[i + 3]!
        break
      }
      i += 2 + len
    }
    expect(foundMtu).toBe(1500)
    stack.close()
  })
})
