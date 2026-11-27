import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'
import { describe, expect, it, vi } from 'vitest'

import {
  DNS_TCP_SENTINEL,
  FknNetStack,
  ip4,
  ip4str,
  type IcmpErrorNotice,
  type IcmpReply,
  type IcmpTransport,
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
})
