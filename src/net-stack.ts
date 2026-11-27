import { NetStack, ip4, ip4str, type NetStackOptions } from 'unkernel/web'

const ETH_HEADER_LEN = 14
const IP_HEADER_LEN = 20
const UDP_HEADER_LEN = 8
const ICMP_HEADER_LEN = 8
const ETH_MIN_IPV4_LEN = ETH_HEADER_LEN + IP_HEADER_LEN

const PROTO_ICMP = 1
const PROTO_TCP = 6
const PROTO_UDP = 17

const ICMP_ECHO_REPLY = 0
const ICMP_DEST_UNREACH = 3
const ICMP_ECHO_REQUEST = 8
const ICMP_TIME_EXCEEDED = 11

const DEFAULT_MTU = 1500
const DEFAULT_TTL = 64
const DEFAULT_DNS_TIMEOUT_MS = 1500
const DEFAULT_UDP_IDLE_TIMEOUT_MS = 120_000
const DEFAULT_MAX_UDP_SOCKETS = 256
const DEFAULT_REASSEMBLY_TIMEOUT_MS = 15_000
const UDP_REAPER_INTERVAL_MS = 30_000
const MAX_PENDING_DNS_QUERIES = 256
const MAX_REASSEMBLY_BYTES = 512 * 1024
const MAX_REASSEMBLY_ENTRIES = 32
const MAX_IPV4_PAYLOAD = 65535 - IP_HEADER_LEN
const DNS_TXID_ATTEMPTS = 64

/** Sentinel host passed to `NetBackend.connect()` for TCP DNS traffic addressed to `10.0.2.3`. */
export const DNS_TCP_SENTINEL = '__sh_dns_tcp__'

/** Host handle representing one outbound UDP NAT socket. */
export interface UdpSocketHandle {
  /**
   * Send one datagram toward a numeric IPv4 peer.
   * Callers transfer an isolated copy (not a view into WASM linear memory).
   */
  send(payload: Uint8Array, port: number, address: string): void
  /** Update the IPv4 TTL used on outgoing datagrams from this socket. */
  setTTL?(ttl: number): void
  /** Close the underlying host socket and release resources. */
  close(): void
}

/** Callbacks delivered by a `UdpTransport` socket back into `FknNetStack`. */
export interface UdpSocketEvents {
  /** Deliver an inbound datagram from a remote IPv4/IPv6 peer. */
  onMessage(payload: Uint8Array, remoteAddress: string, remotePort: number): void
  /** Report a socket or relay error back to the stack. */
  onError(err: Error): void
  /** Notify the stack that the underlying host UDP socket has closed. */
  onClose(): void
}

/** Host UDP socket factory backing guest UDP traffic and wire DNS forwarding. */
export interface UdpTransport {
  /** Create and bind a new outbound-capable UDP socket. */
  createSocket(ev: UdpSocketEvents): UdpSocketHandle
  /** Close all open sockets created by this transport. */
  close?(): void
}

/** Parsed ICMP Echo Reply returned by an `IcmpTransport`. */
export interface IcmpReply {
  /** Dotted-quad source IPv4 address of the responder. */
  from: string
  /** Echo identifier matching the request. */
  id: number
  /** Echo sequence number matching the request. */
  seq: number
  /** IPv4 TTL reported on the reply packet. */
  ttl: number
  /** Echo payload bytes returned by the peer. */
  payload: Uint8Array
}

/** Parsed ICMP error notice returned by an `IcmpTransport`. */
export interface IcmpErrorNotice {
  /** Dotted-quad source IPv4 address of the router or host reporting the error. */
  from: string
  /** ICMP type (for example `3` Destination Unreachable or `11` Time Exceeded). */
  type: number
  /** ICMP code refining `type`. */
  code: number
  /** Optional next-hop MTU for `type = 3, code = 4` (Fragmentation Needed). */
  mtu?: number
}

/** Pluggable transport for real off-link ICMP Echo requests and error propagation. */
export interface IcmpTransport {
  /** Send one ICMP Echo request and deliver either its reply or an ICMP error notice. */
  sendEcho(
    req: { dst: string; id: number; seq: number; ttl: number; payload: Uint8Array },
    cb: { onReply: (reply: IcmpReply) => void; onError: (notice: IcmpErrorNotice) => void },
  ): void
  /** Release any open ICMP sockets or pending requests. */
  close?(): void
}

/** Configuration options for `FknNetStack`. */
export interface FknNetStackOptions extends NetStackOptions {
  /** Host UDP transport for arbitrary UDP NAT and wire DNS forwarding. */
  udp?: UdpTransport
  /** Optional host ICMP transport for off-link ping and traceroute errors. */
  icmp?: IcmpTransport
  /** Ordered list of upstream IPv4 recursive resolvers for `10.0.2.3:53` (default `1.1.1.1`, `8.8.8.8`). */
  dnsUpstreams?: readonly string[]
  /** Per-upstream timeout in milliseconds before failing over wire DNS queries (default `1500`). */
  dnsTimeoutMs?: number
  /** Idle duration in milliseconds before reaping inactive UDP NAT sockets (default `120000`). */
  udpIdleTimeoutMs?: number
  /** Maximum concurrent UDP NAT entries kept open before LRU eviction (default `256`). */
  maxUdpSockets?: number
  /** Timeout in milliseconds before dropping incomplete IPv4 fragment sets (default `15000`). */
  reassemblyTimeoutMs?: number
}

interface FragInterval {
  offset: number
  data: Uint8Array
}

interface ReassemblyEntry {
  key: string
  src: number
  dst: number
  proto: number
  tos: number
  ipId: number
  ttl: number
  totalLen: number | null
  fragments: FragInterval[]
  bufferedBytes: number
  headerQuote: Uint8Array | null
  canSendIcmpError: boolean
  timer: ReturnType<typeof setTimeout>
}

interface UdpNatEntry {
  sport: number
  handle: UdpSocketHandle
  lastActive: number
  lastTtl: number
  lastQuote: Uint8Array | null
  lastQuoteSrc: number
}

interface PendingDnsQuery {
  upstreamTxId: number
  origTxId: number
  origQuery: Uint8Array
  questionBytes: Uint8Array
  src: number
  sport: number
  dst: number
  upstreamIdx: number
  timer: ReturnType<typeof setTimeout>
}

function sum16(u8: Uint8Array, off: number, len: number, initial = 0): number {
  let sum = initial
  const end = off + len
  let i = off
  for (; i + 1 < end; i += 2) {
    sum += (u8[i]! << 8) | u8[i + 1]!
  }
  if (i < end) {
    sum += u8[i]! << 8
  }
  return sum
}

function foldChecksum(sum: number): number {
  let s = sum
  while (s > 0xffff) {
    s = (s & 0xffff) + Math.floor(s / 0x10000)
  }
  return ~s & 0xffff
}

function pseudoHeaderSum(src: number, dst: number, proto: number, l4Len: number): number {
  return (src >>> 16) + (src & 0xffff) + (dst >>> 16) + (dst & 0xffff) + proto + l4Len
}

/** Parse a dotted-quad IPv4 string (including optional `::ffff:` mapped prefix) into a uint32. */
export function parseIpv4String(input: string): number | null {
  const normalized = normalizeIpv4Text(input)
  const parts = normalized.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function normalizeIpv4Text(input: string): string {
  const trimmed = input.trim().toLowerCase()
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed
}

function isLocalSubnet(ip: number, net: number, mask: number): boolean {
  return ((ip & mask) >>> 0) === net
}

function isBroadcastIp(ip: number, net: number, mask: number): boolean {
  return ip === 0xffffffff || ip === ((net | ~mask) >>> 0)
}

function isMulticastIp(ip: number): boolean {
  return ip >>> 28 === 14
}

function isLoopbackIp(ip: number): boolean {
  return ip >>> 24 === 127
}

function isUnspecifiedIp(ip: number): boolean {
  return ip >>> 24 === 0
}

function isIcmpErrorType(icmpType: number): boolean {
  return icmpType === 3 || icmpType === 4 || icmpType === 5 || icmpType === 11 || icmpType === 12
}

function isEgressRefusalError(err: Error): boolean {
  return /non-public|egress.*refused|eacces|eperm|permission denied/i.test(err.message)
}

function asciiLower(byte: number): number {
  return byte >= 65 && byte <= 90 ? byte + 32 : byte
}

/** Extract the single uncompressed DNS question section (QNAME + QTYPE + QCLASS), or `null` if unsupported. */
function parseDnsQuestion(pkt: Uint8Array): Uint8Array | null {
  if (pkt.length < 17) return null
  if ((pkt[2]! & 0x80) !== 0) return null
  const qdcount = (pkt[4]! << 8) | pkt[5]!
  if (qdcount !== 1) return null

  let off = 12
  let sawNull = false
  while (off < pkt.length) {
    const labelLen = pkt[off]!
    if (labelLen === 0) {
      off += 1
      sawNull = true
      break
    }
    if ((labelLen & 0xc0) !== 0 || labelLen > 63 || off + 1 + labelLen >= pkt.length) {
      return null
    }
    off += 1 + labelLen
  }

  if (!sawNull || off + 4 > pkt.length) return null
  return pkt.slice(12, off + 4)
}

function dnsReplyMatchesQuestion(reply: Uint8Array, expectedQuestion: Uint8Array): boolean {
  if (reply.length < 12 + expectedQuestion.length) return false
  if ((reply[2]! & 0x80) === 0) return false
  const qdcount = (reply[4]! << 8) | reply[5]!
  if (qdcount !== 1) return false

  const qnameBytes = expectedQuestion.length - 4
  let pos = 0
  while (pos < qnameBytes) {
    const expectedLen = expectedQuestion[pos]!
    if (reply[12 + pos]! !== expectedLen) return false
    pos += 1
    if (expectedLen === 0) break
    for (let j = 0; j < expectedLen; j++) {
      if (pos >= qnameBytes) return false
      if (asciiLower(reply[12 + pos]!) !== asciiLower(expectedQuestion[pos]!)) return false
      pos += 1
    }
  }

  if (pos !== qnameBytes) return false
  for (let i = 0; i < 4; i++) {
    if (reply[12 + qnameBytes + i]! !== expectedQuestion[qnameBytes + i]!) return false
  }
  return true
}

function isContiguous(fragments: FragInterval[], totalLen: number): boolean {
  let cursor = 0
  for (const seg of fragments) {
    if (seg.offset > cursor) return false
    const end = seg.offset + seg.data.length
    if (end > cursor) cursor = end
    if (cursor >= totalLen) return true
  }
  return cursor >= totalLen
}

/**
 * Virtual network stack extending `unkernel`'s `NetStack` with arbitrary UDP NAT,
 * wire-level UDP and TCP DNS forwarding, IPv4 fragmentation/reassembly, gateway TTL
 * handling, and a pluggable ICMP transport seam.
 */
export class FknNetStack extends NetStack {
  private readonly udpTransport?: UdpTransport
  private readonly icmpTransport?: IcmpTransport
  private readonly dnsUpstreams: string[]
  private readonly dnsTimeoutMs: number
  private readonly udpIdleTimeoutMs: number
  private readonly maxUdpSockets: number
  private readonly reassemblyTimeoutMs: number

  private readonly udpNat = new Map<number, UdpNatEntry>()
  private udpReaperTimer: ReturnType<typeof setInterval> | null = null

  private dnsSock: UdpSocketHandle | null = null
  private dnsSockFailed = false
  private readonly pendingDns = new Map<number, PendingDnsQuery>()

  private readonly reassembly = new Map<string, ReassemblyEntry>()
  private reassemblyBytes = 0
  private closed = false

  constructor(opts: FknNetStackOptions) {
    super(opts)
    this.udpTransport = opts.udp
    this.icmpTransport = opts.icmp
    this.dnsUpstreams = (opts.dnsUpstreams ?? ['1.1.1.1', '8.8.8.8']).map(normalizeIpv4Text)
    this.dnsTimeoutMs = opts.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS
    this.udpIdleTimeoutMs = opts.udpIdleTimeoutMs ?? DEFAULT_UDP_IDLE_TIMEOUT_MS
    this.maxUdpSockets = Math.max(1, opts.maxUdpSockets ?? DEFAULT_MAX_UDP_SOCKETS)
    this.reassemblyTimeoutMs = opts.reassemblyTimeoutMs ?? DEFAULT_REASSEMBLY_TIMEOUT_MS
  }

  override backendHost(ip: number): string | null {
    if (ip === this.dns) return DNS_TCP_SENTINEL
    return super.backendHost(ip)
  }

  override ipv4(f: Uint8Array): void {
    if (f.length < ETH_MIN_IPV4_LEN || f[ETH_HEADER_LEN] >> 4 !== 4) return
    const dv = new DataView(f.buffer, f.byteOffset, f.byteLength)
    const ihl = (f[ETH_HEADER_LEN] & 0x0f) * 4
    if (ihl < IP_HEADER_LEN) return
    const total = dv.getUint16(ETH_HEADER_LEN + 2)
    // Match base NetStack: total === 0 can occur on virtual NIC frames meaning full frame length.
    const end = Math.min(f.length, total ? ETH_HEADER_LEN + total : f.length)
    if (end < ETH_HEADER_LEN + ihl) return

    this.guestMac = f.slice(6, 12)
    const flagsFrag = dv.getUint16(ETH_HEADER_LEN + 6)
    const mf = (flagsFrag & 0x2000) !== 0
    const fragOffset = (flagsFrag & 0x1fff) * 8

    if (!mf && fragOffset === 0) {
      this.dispatchIpv4(f, dv, ETH_HEADER_LEN + ihl, end)
      return
    }

    const reassembled = this.pushFragment(f, dv, ihl, end, fragOffset, mf)
    if (reassembled) {
      const rdv = new DataView(reassembled.buffer, reassembled.byteOffset, reassembled.byteLength)
      this.dispatchIpv4(reassembled, rdv, ETH_MIN_IPV4_LEN, reassembled.length)
    }
  }

  override sendUdp(
    src: number,
    sport: number,
    dst: number,
    dport: number,
    payload: Uint8Array,
    dstMac?: Uint8Array,
    ttl = DEFAULT_TTL,
  ): void {
    const seg = new Uint8Array(UDP_HEADER_LEN + payload.length)
    const dv = new DataView(seg.buffer)
    dv.setUint16(0, sport)
    dv.setUint16(2, dport)
    dv.setUint16(4, seg.length)
    seg.set(payload, UDP_HEADER_LEN)
    const csum = foldChecksum(sum16(seg, 0, seg.length, pseudoHeaderSum(src, dst, PROTO_UDP, seg.length))) || 0xffff
    dv.setUint16(6, csum)
    this.sendIpPayload(src, dst, PROTO_UDP, seg, { ttl, dstMac })
  }

  /** Wrap an L4 payload in Ethernet + IPv4 headers and fragment across the configured MTU if needed. */
  sendIpPayload(
    src: number,
    dst: number,
    proto: number,
    l4Payload: Uint8Array,
    opts: { ttl?: number; dstMac?: Uint8Array } = {},
  ): void {
    const mtu = this.mtu ?? DEFAULT_MTU
    const maxIpPayload = Math.max(8, mtu - IP_HEADER_LEN)
    const ttl = opts.ttl ?? DEFAULT_TTL
    const dstMac = opts.dstMac ?? this.guestMac

    if (l4Payload.length <= maxIpPayload) {
      const frame = this.buildIpFragmentFrame(
        src,
        dst,
        proto,
        l4Payload,
        0,
        l4Payload.length,
        (this.ipId = (this.ipId + 1) & 0xffff),
        0x4000,
        ttl,
        dstMac,
      )
      this.emit(frame)
      return
    }

    const id = (this.ipId = (this.ipId + 1) & 0xffff)
    const fragStep = maxIpPayload & ~7
    for (let off = 0; off < l4Payload.length; off += fragStep) {
      const chunkLen = Math.min(fragStep, l4Payload.length - off)
      const more = off + chunkLen < l4Payload.length
      const flagsFrag = (more ? 0x2000 : 0) | (off >>> 3)
      const frame = this.buildIpFragmentFrame(
        src,
        dst,
        proto,
        l4Payload,
        off,
        chunkLen,
        id,
        flagsFrag,
        ttl,
        dstMac,
      )
      this.emit(frame)
    }
  }

  override close(): void {
    if (this.closed) return
    this.closed = true

    if (this.udpReaperTimer) {
      clearInterval(this.udpReaperTimer)
      this.udpReaperTimer = null
    }

    for (const entry of [...this.udpNat.values()]) {
      try {
        entry.handle.close()
      } catch {}
    }
    this.udpNat.clear()

    this.closePendingDns()
    if (this.dnsSock) {
      try {
        this.dnsSock.close()
      } catch {}
      this.dnsSock = null
    }

    for (const entry of this.reassembly.values()) {
      clearTimeout(entry.timer)
    }
    this.reassembly.clear()
    this.reassemblyBytes = 0

    try {
      this.icmpTransport?.close?.()
    } catch {}
    try {
      this.udpTransport?.close?.()
    } catch {}

    super.close()
  }

  private buildIpFragmentFrame(
    src: number,
    dst: number,
    proto: number,
    l4Payload: Uint8Array,
    off: number,
    chunkLen: number,
    ipId: number,
    flagsFrag: number,
    ttl: number,
    dstMac: Uint8Array,
  ): Uint8Array {
    const f = new Uint8Array(ETH_MIN_IPV4_LEN + chunkLen)
    f.set(dstMac, 0)
    f.set(this.gwMac, 6)
    f[12] = 0x08
    f[13] = 0x00
    const dv = new DataView(f.buffer)
    f[14] = 0x45
    dv.setUint16(16, IP_HEADER_LEN + chunkLen)
    dv.setUint16(18, ipId)
    dv.setUint16(20, flagsFrag)
    f[22] = ttl & 0xff
    f[23] = proto
    dv.setUint32(26, src)
    dv.setUint32(30, dst)
    dv.setUint16(24, foldChecksum(sum16(f, ETH_HEADER_LEN, IP_HEADER_LEN)))
    f.set(l4Payload.subarray(off, off + chunkLen), ETH_MIN_IPV4_LEN)
    return f
  }

  private dispatchIpv4(f: Uint8Array, dv: DataView, l4: number, end: number): void {
    const ttl = f[ETH_HEADER_LEN + 8]!
    const proto = f[ETH_HEADER_LEN + 9]!
    const src = dv.getUint32(ETH_HEADER_LEN + 12)
    const dst = dv.getUint32(ETH_HEADER_LEN + 16)

    const localTarget =
      dst === this.gw ||
      dst === this.dns ||
      dst === this.guest ||
      isBroadcastIp(dst, this.net, this.mask) ||
      isMulticastIp(dst)

    const routedUnicast =
      !localTarget &&
      !isLocalSubnet(dst, this.net, this.mask) &&
      !isLoopbackIp(dst) &&
      !isUnspecifiedIp(dst)

    if (routedUnicast && ttl <= 1) {
      this.emitIcmpError(f, dv, l4, end, this.gw, src, dst, ICMP_TIME_EXCEEDED, 0)
      return
    }

    const outboundTtl = routedUnicast ? ttl - 1 : ttl

    if (proto === PROTO_TCP) {
      this.tcpInput(f, dv, src, dst, l4, end)
    } else if (proto === PROTO_UDP) {
      this.handleUdp(f, dv, src, dst, l4, end, outboundTtl)
    } else if (proto === PROTO_ICMP) {
      this.handleIcmp(f, dv, src, dst, l4, end, outboundTtl)
    } else if (!isBroadcastIp(dst, this.net, this.mask) && !isMulticastIp(dst)) {
      this.emitIcmpError(f, dv, l4, end, localTarget ? dst : this.gw, src, dst, ICMP_DEST_UNREACH, 2)
    }
  }

  private handleUdp(
    f: Uint8Array,
    dv: DataView,
    src: number,
    dst: number,
    l4: number,
    end: number,
    outboundTtl: number,
  ): void {
    if (end - l4 < UDP_HEADER_LEN) return
    const sport = dv.getUint16(l4)
    const dport = dv.getUint16(l4 + 2)
    const udpLen = dv.getUint16(l4 + 4)
    if (udpLen < UDP_HEADER_LEN) return
    const payload = f.subarray(l4 + UDP_HEADER_LEN, Math.min(end, l4 + udpLen))

    if (dport === 67 && (dst === 0xffffffff || dst === this.gw || isBroadcastIp(dst, this.net, this.mask))) {
      this.dhcp(payload)
      return
    }

    if (dport === 53 && (dst === this.dns || dst === this.gw)) {
      this.handleWireDnsQuery(payload, src, sport, dst)
      return
    }

    if (isBroadcastIp(dst, this.net, this.mask) || isMulticastIp(dst) || isUnspecifiedIp(dst)) {
      return
    }

    if (dst === this.gw || dst === this.dns || dst === this.guest) {
      this.emitIcmpError(f, dv, l4, end, dst, src, dst, ICMP_DEST_UNREACH, 3)
      return
    }

    if (isLocalSubnet(dst, this.net, this.mask) || isLoopbackIp(dst)) {
      this.emitIcmpError(f, dv, l4, end, this.gw, src, dst, ICMP_DEST_UNREACH, 1)
      return
    }

    if (sport === 0 || dport === 0) {
      this.emitIcmpError(f, dv, l4, end, this.gw, src, dst, ICMP_DEST_UNREACH, 3)
      return
    }

    if (!this.udpTransport) {
      this.emitIcmpError(f, dv, l4, end, dst, src, dst, ICMP_DEST_UNREACH, 3)
      return
    }

    const entry = this.getOrCreateUdpNat(sport)
    if (!entry) return
    entry.lastActive = Date.now()
    entry.lastQuote = f.slice(ETH_HEADER_LEN, Math.min(end, l4 + UDP_HEADER_LEN))
    entry.lastQuoteSrc = src
    if (outboundTtl !== entry.lastTtl) {
      entry.lastTtl = outboundTtl
      entry.handle.setTTL?.(outboundTtl)
    }
    entry.handle.send(payload.slice(), dport, ip4str(dst))
  }

  private getOrCreateUdpNat(sport: number): UdpNatEntry | null {
    const existing = this.udpNat.get(sport)
    if (existing) {
      this.udpNat.delete(sport)
      this.udpNat.set(sport, existing)
      return existing
    }

    while (this.udpNat.size >= this.maxUdpSockets) {
      const oldestKey = this.udpNat.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.udpNat.get(oldestKey)
      this.udpNat.delete(oldestKey)
      try {
        oldest?.handle.close()
      } catch {}
    }

    let alive = true
    const entry: UdpNatEntry = {
      sport,
      handle: undefined as unknown as UdpSocketHandle,
      lastActive: Date.now(),
      lastTtl: DEFAULT_TTL,
      lastQuote: null,
      lastQuoteSrc: this.guest,
    }
    this.udpNat.set(sport, entry)

    let handle: UdpSocketHandle
    try {
      handle = this.udpTransport!.createSocket({
        onMessage: (msg, remoteAddress, remotePort) => {
          if (this.closed || this.udpNat.get(sport) !== entry) return
          const remoteIp = parseIpv4String(remoteAddress)
          if (remoteIp === null || remotePort < 1 || remotePort > 65535) return
          entry.lastActive = Date.now()
          this.sendUdp(remoteIp, remotePort, this.guest, sport, msg)
        },
        onError: (err) => {
          if (this.closed || this.udpNat.get(sport) !== entry) return
          this.log?.(`[net] udp :${sport}: ${err.message}`)
          const quote = entry.lastQuote
          // Relay data-port sends ack on queue without per-packet egress errors, so this only fires on async/RPC errors.
          if (quote && isEgressRefusalError(err)) {
            entry.lastQuote = null
            this.emitIcmpErrorFromQuote(this.gw, entry.lastQuoteSrc, ICMP_DEST_UNREACH, 13, quote)
          }
        },
        onClose: () => {
          alive = false
          if (this.udpNat.get(sport) === entry) {
            this.udpNat.delete(sport)
          }
        },
      })
    } catch (err: unknown) {
      if (this.udpNat.get(sport) === entry) {
        this.udpNat.delete(sport)
      }
      this.log?.(`[net] udp :${sport}: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }

    if (!alive) {
      try {
        handle.close()
      } catch {}
      return null
    }

    entry.handle = handle
    this.ensureUdpReaper()
    return entry
  }

  private ensureUdpReaper(): void {
    if (this.udpReaperTimer || this.closed) return
    const interval = Math.min(UDP_REAPER_INTERVAL_MS, Math.max(50, Math.floor(this.udpIdleTimeoutMs / 2)))
    this.udpReaperTimer = setInterval(() => {
      const now = Date.now()
      for (const [sport, entry] of [...this.udpNat.entries()]) {
        if (now - entry.lastActive >= this.udpIdleTimeoutMs) {
          this.udpNat.delete(sport)
          try {
            entry.handle.close()
          } catch {}
        }
      }
      if (this.udpNat.size === 0 && this.udpReaperTimer) {
        clearInterval(this.udpReaperTimer)
        this.udpReaperTimer = null
      }
    }, interval)
    if (typeof (this.udpReaperTimer as { unref?: () => void }).unref === 'function') {
      ;(this.udpReaperTimer as { unref: () => void }).unref()
    }
  }

  private handleWireDnsQuery(q: Uint8Array, src: number, sport: number, dst: number): void {
    const origQuery = q.slice()
    const questionBytes = parseDnsQuestion(origQuery)
    const upstreamTxId = questionBytes && this.udpTransport && this.dnsUpstreams.length > 0 ? this.allocateDnsTxId() : null
    const dnsSock = upstreamTxId !== null ? this.ensureDnsSocket() : null

    if (!dnsSock || upstreamTxId === null || !questionBytes) {
      void super.dnsQuery(origQuery, src, sport, dst)
      return
    }

    this.stats.dns++

    if (this.pendingDns.size >= MAX_PENDING_DNS_QUERIES) {
      const oldestKey = this.pendingDns.keys().next().value
      if (oldestKey !== undefined) {
        const oldest = this.pendingDns.get(oldestKey)
        this.pendingDns.delete(oldestKey)
        if (oldest) clearTimeout(oldest.timer)
      }
    }

    const origTxId = (origQuery[0]! << 8) | origQuery[1]!
    const outboundQuery = origQuery.slice()
    outboundQuery[0] = upstreamTxId >>> 8
    outboundQuery[1] = upstreamTxId & 0xff

    const pending: PendingDnsQuery = {
      upstreamTxId,
      origTxId,
      origQuery,
      questionBytes,
      src,
      sport,
      dst,
      upstreamIdx: 0,
      timer: setTimeout(() => this.onDnsTimeout(pending), this.dnsTimeoutMs),
    }

    this.pendingDns.set(upstreamTxId, pending)
    this.dnsSockFailed = false
    dnsSock.send(outboundQuery, 53, this.dnsUpstreams[0]!)
    // Synchronous close/failure in a transport error handler resets dnsSock.
    if (this.dnsSockFailed && this.pendingDns.has(upstreamTxId)) {
      this.fallbackPendingDns(pending)
    }
  }

  private ensureDnsSocket(): UdpSocketHandle | null {
    if (this.dnsSock) return this.dnsSock
    if (!this.udpTransport || this.closed) return null

    let sock!: UdpSocketHandle
    let sockClosed = false
    const resetSocket = (fallbackAll: boolean) => {
      sockClosed = true
      this.dnsSockFailed = true
      if (this.dnsSock === sock) {
        this.dnsSock = null
      }
      if (fallbackAll) {
        for (const pending of [...this.pendingDns.values()]) {
          this.fallbackPendingDns(pending)
        }
      }
    }

    try {
      sock = this.udpTransport.createSocket({
        onMessage: (reply, remoteAddress, remotePort) => {
          if (this.closed || sockClosed || remotePort !== 53 || reply.length < 12) return
          const upstreamTxId = (reply[0]! << 8) | reply[1]!
          const pending = this.pendingDns.get(upstreamTxId)
          if (!pending) return

          const remoteIpText = normalizeIpv4Text(remoteAddress)
          const triedUpstreams = this.dnsUpstreams.slice(0, pending.upstreamIdx + 1)
          if (!triedUpstreams.includes(remoteIpText)) return
          if (!dnsReplyMatchesQuestion(reply, pending.questionBytes)) return

          this.pendingDns.delete(upstreamTxId)
          clearTimeout(pending.timer)
          const fixed = reply.slice()
          fixed[0] = pending.origTxId >>> 8
          fixed[1] = pending.origTxId & 0xff
          this.sendUdp(pending.dst, 53, pending.src, pending.sport, fixed)
        },
        onError: (err) => {
          this.log?.(`[net] dns forwarder error: ${err.message}`)
          try {
            sock.close()
          } catch {}
          resetSocket(true)
        },
        onClose: () => {
          resetSocket(false)
        },
      })
    } catch (err: unknown) {
      this.log?.(`[net] dns forwarder init error: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }

    if (sockClosed) return null
    this.dnsSock = sock
    return sock
  }

  private onDnsTimeout(pending: PendingDnsQuery): void {
    if (this.closed || this.pendingDns.get(pending.upstreamTxId) !== pending) return

    const nextIdx = pending.upstreamIdx + 1
    if (nextIdx < this.dnsUpstreams.length && this.dnsSock) {
      pending.upstreamIdx = nextIdx
      pending.timer = setTimeout(() => this.onDnsTimeout(pending), this.dnsTimeoutMs)
      const outboundQuery = pending.origQuery.slice()
      outboundQuery[0] = pending.upstreamTxId >>> 8
      outboundQuery[1] = pending.upstreamTxId & 0xff
      this.dnsSock.send(outboundQuery, 53, this.dnsUpstreams[nextIdx]!)
      return
    }

    this.fallbackPendingDns(pending)
  }

  private fallbackPendingDns(pending: PendingDnsQuery): void {
    if (this.pendingDns.get(pending.upstreamTxId) !== pending) return
    this.pendingDns.delete(pending.upstreamTxId)
    clearTimeout(pending.timer)
    if (!this.closed) {
      // super.dnsQuery() increments stats.dns itself, so undo our earlier count first.
      this.stats.dns = Math.max(0, this.stats.dns - 1)
      void super.dnsQuery(pending.origQuery, pending.src, pending.sport, pending.dst)
    }
  }

  private closePendingDns(): void {
    for (const pending of this.pendingDns.values()) {
      clearTimeout(pending.timer)
    }
    this.pendingDns.clear()
  }

  private allocateDnsTxId(): number | null {
    const buf = new Uint16Array(1)
    for (let i = 0; i < DNS_TXID_ATTEMPTS; i++) {
      crypto.getRandomValues(buf)
      const candidate = buf[0]!
      if (!this.pendingDns.has(candidate)) {
        return candidate
      }
    }
    return null
  }

  private handleIcmp(
    f: Uint8Array,
    dv: DataView,
    src: number,
    dst: number,
    l4: number,
    end: number,
    outboundTtl: number,
  ): void {
    if (end - l4 < ICMP_HEADER_LEN) return
    const type = f[l4]!
    const code = f[l4 + 1]!
    if (type !== ICMP_ECHO_REQUEST || code !== 0) return

    if (dst === this.gw || dst === this.dns || dst === this.guest) {
      const reply = f.slice(l4, end)
      reply[0] = ICMP_ECHO_REPLY
      reply[1] = 0
      reply[2] = 0
      reply[3] = 0
      const csum = foldChecksum(sum16(reply, 0, reply.length))
      reply[2] = csum >>> 8
      reply[3] = csum & 0xff
      this.sendIpPayload(dst, src, PROTO_ICMP, reply, { ttl: DEFAULT_TTL })
      return
    }

    if (isBroadcastIp(dst, this.net, this.mask) || isMulticastIp(dst) || isUnspecifiedIp(dst)) {
      return
    }

    if (isLocalSubnet(dst, this.net, this.mask) || isLoopbackIp(dst)) {
      this.emitIcmpError(f, dv, l4, end, this.gw, src, dst, ICMP_DEST_UNREACH, 1)
      return
    }

    const id = dv.getUint16(l4 + 4)
    const seq = dv.getUint16(l4 + 6)
    const quote = f.slice(ETH_HEADER_LEN, Math.min(end, l4 + ICMP_HEADER_LEN))

    if (!this.icmpTransport) {
      this.emitIcmpErrorFromQuote(this.gw, src, ICMP_DEST_UNREACH, 13, quote)
      return
    }

    const payload = f.slice(l4 + ICMP_HEADER_LEN, end)
    let settled = false
    this.icmpTransport.sendEcho(
      { dst: ip4str(dst), id, seq, ttl: outboundTtl, payload },
      {
        onReply: (r) => {
          if (this.closed || settled) return
          settled = true
          const replyLen = ICMP_HEADER_LEN + r.payload.length
          const msg = new Uint8Array(replyLen)
          const rdv = new DataView(msg.buffer)
          msg[0] = ICMP_ECHO_REPLY
          msg[1] = 0
          rdv.setUint16(4, r.id)
          rdv.setUint16(6, r.seq)
          msg.set(r.payload, ICMP_HEADER_LEN)
          rdv.setUint16(2, foldChecksum(sum16(msg, 0, replyLen)))
          const fromIp = parseIpv4String(r.from) ?? dst
          this.sendIpPayload(fromIp, src, PROTO_ICMP, msg, { ttl: r.ttl })
        },
        onError: (notice) => {
          if (this.closed || settled) return
          settled = true
          const fromIp = parseIpv4String(notice.from) ?? this.gw
          this.emitIcmpErrorFromQuote(fromIp, src, notice.type, notice.code, quote, notice.mtu ?? 0)
        },
      },
    )
  }

  private canSendIcmpError(
    f: Uint8Array,
    dv: DataView,
    l4: number,
    end: number,
    origSrc: number,
    origDst: number,
  ): boolean {
    if (isBroadcastIp(origDst, this.net, this.mask) || isMulticastIp(origDst)) return false
    if (isUnspecifiedIp(origSrc)) return false
    if ((dv.getUint16(ETH_HEADER_LEN + 6) & 0x1fff) !== 0) return false
    const proto = f[ETH_HEADER_LEN + 9]
    if (proto === PROTO_ICMP && end > l4 && isIcmpErrorType(f[l4]!)) return false
    return true
  }

  private emitIcmpError(
    f: Uint8Array,
    dv: DataView,
    l4: number,
    end: number,
    responderIp: number,
    origSrc: number,
    origDst: number,
    type: number,
    code: number,
    mtu = 0,
  ): void {
    if (!this.canSendIcmpError(f, dv, l4, end, origSrc, origDst)) return
    const quote = f.subarray(ETH_HEADER_LEN, Math.min(end, l4 + 8))
    this.emitIcmpErrorFromQuote(responderIp, origSrc, type, code, quote, mtu)
  }

  private emitIcmpErrorFromQuote(
    responderIp: number,
    dstIp: number,
    type: number,
    code: number,
    quote: Uint8Array,
    mtu = 0,
  ): void {
    const len = ICMP_HEADER_LEN + quote.length
    const msg = new Uint8Array(len)
    const dv = new DataView(msg.buffer)
    msg[0] = type
    msg[1] = code
    if (type === ICMP_DEST_UNREACH && code === 4 && mtu > 0) {
      dv.setUint16(6, mtu)
    }
    msg.set(quote, ICMP_HEADER_LEN)
    dv.setUint16(2, foldChecksum(sum16(msg, 0, len)))
    this.sendIpPayload(responderIp, dstIp, PROTO_ICMP, msg, { ttl: DEFAULT_TTL })
  }

  private pushFragment(
    f: Uint8Array,
    dv: DataView,
    ihl: number,
    frameEnd: number,
    fragOffset: number,
    mf: boolean,
  ): Uint8Array | null {
    const payloadStart = ETH_HEADER_LEN + ihl
    const fragData = f.subarray(payloadStart, frameEnd)
    const fragLen = fragData.length
    if (fragLen === 0 || (mf && fragLen % 8 !== 0) || fragOffset + fragLen > MAX_IPV4_PAYLOAD) {
      return null
    }

    const tos = f[ETH_HEADER_LEN + 1]!
    const ipId = dv.getUint16(ETH_HEADER_LEN + 4)
    const ttl = f[ETH_HEADER_LEN + 8]!
    const proto = f[ETH_HEADER_LEN + 9]!
    const src = dv.getUint32(ETH_HEADER_LEN + 12)
    const dst = dv.getUint32(ETH_HEADER_LEN + 16)
    const key = `${src}:${dst}:${proto}:${ipId}`

    const copy = new Uint8Array(fragData)
    let entry = this.reassembly.get(key)
    if (!entry) {
      while (this.reassembly.size >= MAX_REASSEMBLY_ENTRIES) {
        const oldestKey = this.reassembly.keys().next().value
        if (oldestKey === undefined) break
        this.deleteReassemblyEntry(oldestKey)
      }
      entry = {
        key,
        src,
        dst,
        proto,
        tos,
        ipId,
        ttl,
        totalLen: null,
        fragments: [],
        bufferedBytes: 0,
        headerQuote: null,
        canSendIcmpError: false,
        timer: setTimeout(() => this.onReassemblyTimeout(key), this.reassemblyTimeoutMs),
      }
      this.reassembly.set(key, entry)
    }

    while (this.reassemblyBytes + copy.length > MAX_REASSEMBLY_BYTES && this.reassembly.size > 0) {
      const oldestKey = this.reassembly.keys().next().value
      if (oldestKey === undefined) break
      this.deleteReassemblyEntry(oldestKey)
      if (oldestKey === key) {
        return null
      }
    }

    if (fragOffset === 0 && !entry.headerQuote) {
      entry.ttl = ttl
      entry.tos = tos
      entry.headerQuote = f.slice(ETH_HEADER_LEN, Math.min(frameEnd, payloadStart + 8))
      entry.canSendIcmpError =
        !isBroadcastIp(dst, this.net, this.mask) &&
        !isMulticastIp(dst) &&
        !isUnspecifiedIp(src) &&
        !(proto === PROTO_ICMP && fragLen > 0 && isIcmpErrorType(copy[0]!))
    }

    if (!mf) {
      const endPos = fragOffset + fragLen
      if (entry.totalLen !== null && entry.totalLen !== endPos) {
        this.deleteReassemblyEntry(key)
        return null
      }
      if (entry.fragments.some((seg) => seg.offset + seg.data.length > endPos)) {
        this.deleteReassemblyEntry(key)
        return null
      }
      entry.totalLen = endPos
    }

    if (entry.totalLen !== null && fragOffset + fragLen > entry.totalLen) {
      this.deleteReassemblyEntry(key)
      return null
    }

    const dup = entry.fragments.some((seg) => seg.offset === fragOffset && seg.data.length === copy.length)
    if (!dup) {
      entry.fragments.push({ offset: fragOffset, data: copy })
      entry.fragments.sort((a, b) => a.offset - b.offset)
      entry.bufferedBytes += copy.length
      this.reassemblyBytes += copy.length
    }

    if (entry.totalLen === null || !isContiguous(entry.fragments, entry.totalLen)) {
      return null
    }

    const totalPayload = entry.totalLen
    const synthetic = new Uint8Array(ETH_MIN_IPV4_LEN + totalPayload)
    synthetic.set(this.gwMac, 0)
    synthetic.set(this.guestMac, 6)
    synthetic[12] = 0x08
    synthetic[13] = 0x00
    const sdv = new DataView(synthetic.buffer)
    synthetic[14] = 0x45
    synthetic[15] = entry.tos
    sdv.setUint16(16, IP_HEADER_LEN + totalPayload)
    sdv.setUint16(18, entry.ipId)
    sdv.setUint16(20, 0)
    synthetic[22] = entry.ttl
    synthetic[23] = entry.proto
    sdv.setUint32(26, entry.src)
    sdv.setUint32(30, entry.dst)
    sdv.setUint16(24, foldChecksum(sum16(synthetic, ETH_HEADER_LEN, IP_HEADER_LEN)))

    for (const seg of entry.fragments) {
      synthetic.set(seg.data, ETH_MIN_IPV4_LEN + seg.offset)
    }

    this.deleteReassemblyEntry(key)
    return synthetic
  }

  private deleteReassemblyEntry(key: string): void {
    const entry = this.reassembly.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    this.reassembly.delete(key)
    this.reassemblyBytes = Math.max(0, this.reassemblyBytes - entry.bufferedBytes)
  }

  private onReassemblyTimeout(key: string): void {
    const entry = this.reassembly.get(key)
    if (!entry) return
    const { src, headerQuote, canSendIcmpError } = entry
    this.deleteReassemblyEntry(key)
    if (!this.closed && headerQuote && canSendIcmpError) {
      this.emitIcmpErrorFromQuote(this.gw, src, ICMP_TIME_EXCEEDED, 1, headerQuote)
    }
  }
}

export { ip4, ip4str }
