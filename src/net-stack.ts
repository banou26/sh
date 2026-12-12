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
const DEFAULT_IP_IDLE_TIMEOUT_MS = 45_000
const DEFAULT_IP_SIGNED_OUT_RETRY_MS = 30_000
const DEFAULT_IP_CAPACITY_RETRY_MS = 30_000
const DEFAULT_IP_UNAVAILABLE_BASE_RETRY_MS = 1_000
const DEFAULT_IP_UNAVAILABLE_MAX_RETRY_MS = 60_000
const UDP_REAPER_INTERVAL_MS = 30_000
const MAX_PENDING_DNS_QUERIES = 256
const MAX_PENDING_IP_PACKETS = 64
const MAX_PENDING_IP_BYTES = 256 * 1024
const TUNNEL_FLOW_TTL_MS = 60_000
const MAX_TUNNEL_FLOWS = 256
const MIN_TUNNEL_MTU = 68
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

/** Error codes emitted when opening a WebVPN IP packet tunnel fails. */
export type IpTunnelErrorCode = 'denied' | 'signed-out' | 'capacity' | 'unsupported' | 'unavailable'

/** Termination reasons emitted when an open WebVPN IP packet tunnel closes. */
export type IpTunnelEndReason = 'closed' | 'idle' | 'signed-out' | 'unavailable'

/** Active Layer-3 IPv4 packet tunnel handle compatible with `@fkn/lib/ip`. */
export interface IpTunnelHandle {
  /** Tunnel source IPv4 address assigned by the relay. */
  ipv4: string
  /** Maximum Layer-3 IPv4 packet size accepted by the tunnel. */
  mtu: number
  /** Stream of inbound raw IPv4 packets from the relay. */
  readable: ReadableStream<Uint8Array>
  /** Queue one outbound raw IPv4 packet with source `ipv4`. */
  send(packet: Uint8Array): boolean
  /** Resolves when the tunnel closes with its termination reason. */
  closed: Promise<{ reason: IpTunnelEndReason }>
  /** Close the tunnel and release its relay address. */
  close(): Promise<void>
}

/** Factory opening an on-demand WebVPN Layer-3 IPv4 tunnel. */
export interface IpTunnelTransport {
  /** Open one raw IPv4 packet tunnel session. */
  openTunnel(): Promise<IpTunnelHandle>
}

/** Observable state of the stack's on-demand WebVPN IP tunnel. */
export interface IpTunnelStatus {
  /** Current lifecycle state of the IP tunnel. */
  state: 'disabled' | 'idle' | 'opening' | 'open' | 'blocked'
  /** Active tunnel IPv4 address when `state === 'open'`. */
  ipv4: string | null
  /** Active tunnel MTU in bytes when `state === 'open'`. */
  mtu: number | null
  /** Last blocking error code while `state === 'blocked'`. */
  blockedReason: IpTunnelErrorCode | null
}

/** Configuration options for `FknNetStack`. */
export interface FknNetStackOptions extends NetStackOptions {
  /** Host UDP transport for arbitrary UDP NAT and wire DNS forwarding. */
  udp?: UdpTransport
  /** Optional host ICMP transport for off-link ping and traceroute errors. */
  icmp?: IcmpTransport
  /** Optional WebVPN Layer-3 IPv4 packet tunnel transport for ICMP, low-TTL probes, and raw IP protocols. */
  ipTunnel?: IpTunnelTransport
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
  /** Idle duration in milliseconds without outbound tunnel packets before releasing the IP tunnel (default `45000`). */
  ipIdleTimeoutMs?: number
  /** Retry cooldown in milliseconds after a `signed-out` tunnel refusal (default `30000`). */
  ipSignedOutRetryMs?: number
  /** Retry cooldown in milliseconds after a `capacity` tunnel refusal (default `30000`). */
  ipCapacityRetryMs?: number
  /** Initial retry delay in milliseconds after an `unavailable` tunnel failure (default `1000`). */
  ipUnavailableBaseRetryMs?: number
  /** Maximum exponential backoff delay in milliseconds after repeated `unavailable` failures (default `60000`). */
  ipUnavailableMaxRetryMs?: number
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

interface PendingIpPacket {
  packet: Uint8Array
  src: number
  dst: number
  l4: number
  ttl: number
  fallback: () => void
}

const IP_ERROR_CODES = new Set<IpTunnelErrorCode>([
  'denied',
  'signed-out',
  'capacity',
  'unsupported',
  'unavailable',
])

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

/**
 * Incrementally update an internet checksum using RFC 1624 when replacing a 32-bit IPv4 address.
 * When `isUdp` is true, a `0x0000` checksum is preserved as disabled and a computed `0x0000` becomes `0xffff`.
 */
export function updateChecksum32(oldCsum: number, oldIp: number, newIp: number, isUdp = false): number {
  if (isUdp && oldCsum === 0) return 0
  let sum =
    (~oldCsum & 0xffff) +
    (~(oldIp >>> 16) & 0xffff) +
    (~oldIp & 0xffff) +
    ((newIp >>> 16) & 0xffff) +
    (newIp & 0xffff)
  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16)
  }
  const next = ~sum & 0xffff
  return isUdp && next === 0 ? 0xffff : next
}

function buildSubsequentFragmentHeader(baseHdr: Uint8Array, ihl: number): Uint8Array {
  if (ihl === IP_HEADER_LEN) {
    return baseHdr.slice(0, IP_HEADER_LEN)
  }
  const kept: number[] = []
  let pos = IP_HEADER_LEN
  while (pos < ihl) {
    const opt = baseHdr[pos]!
    if (opt === 0) break
    if (opt === 1) {
      pos += 1
      continue
    }
    const optLen = pos + 1 < ihl ? baseHdr[pos + 1]! : 0
    if (optLen < 2 || pos + optLen > ihl) break
    if ((opt & 0x80) !== 0) {
      for (let i = 0; i < optLen; i++) kept.push(baseHdr[pos + i]!)
    }
    pos += optLen
  }
  while (kept.length % 4 !== 0) kept.push(0)
  const hdr = new Uint8Array(IP_HEADER_LEN + kept.length)
  hdr.set(baseHdr.subarray(0, IP_HEADER_LEN), 0)
  hdr.set(kept, IP_HEADER_LEN)
  hdr[0] = 0x40 | (hdr.length >>> 2)
  return hdr
}

function fragmentIpv4ForMtu(pkt: Uint8Array, ihl: number, totalLen: number, maxMtu: number): Uint8Array[] | null {
  const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength)
  const flagsFrag = dv.getUint16(6)
  const origMf = (flagsFrag & 0x2000) !== 0
  const baseOffset = (flagsFrag & 0x1fff) * 8
  const subHdrTemplate = buildSubsequentFragmentHeader(pkt, ihl)
  const maxPayload0 = (maxMtu - ihl) & ~7
  const maxPayloadSub = (maxMtu - subHdrTemplate.length) & ~7
  if (maxPayload0 < 8 || maxPayloadSub < 8) return null

  const payload = pkt.subarray(ihl, totalLen)
  if (baseOffset + payload.length > MAX_IPV4_PAYLOAD) return null

  const fragments: Uint8Array[] = []
  let off = 0
  while (off < payload.length) {
    const isFirst = off === 0
    const hdrTemplate = isFirst ? pkt.subarray(0, ihl) : subHdrTemplate
    const step = isFirst ? maxPayload0 : maxPayloadSub
    const remaining = payload.length - off
    const chunkLen = remaining > step ? step : remaining
    const more = off + chunkLen < payload.length ? true : origMf

    const frag = new Uint8Array(hdrTemplate.length + chunkLen)
    frag.set(hdrTemplate, 0)
    const fdv = new DataView(frag.buffer)
    fdv.setUint16(2, frag.length)
    fdv.setUint16(6, (more ? 0x2000 : 0) | ((baseOffset + off) >>> 3))
    fdv.setUint16(10, 0)
    fdv.setUint16(10, foldChecksum(sum16(frag, 0, hdrTemplate.length)))
    frag.set(payload.subarray(off, off + chunkLen), hdrTemplate.length)
    fragments.push(frag)
    off += chunkLen
  }
  return fragments
}

/** Result of rewriting and MTU-fitting an outbound IPv4 packet for tunnel transmission. */
export type RewriteOutboundResult =
  | { kind: 'packets'; packets: Uint8Array[] }
  | { kind: 'frag-needed'; mtu: number }

/**
 * Rewrite an outbound IPv4 packet for a WebVPN tunnel (replacing `src` with `tunnelIp`,
 * updating `ttl` and L4 checksums incrementally, and enforcing `tunnelMtu` with RFC 791
 * fragmentation or `frag-needed` when DF is set).
 */
export function rewriteOutboundIpv4(
  ipPacket: Uint8Array,
  outboundTtl: number,
  tunnelIp: number,
  tunnelMtu: number,
): RewriteOutboundResult | null {
  if (ipPacket.length < IP_HEADER_LEN || ipPacket[0]! >> 4 !== 4) return null
  const ihl = (ipPacket[0]! & 0x0f) * 4
  if (ihl < IP_HEADER_LEN || ihl > ipPacket.length) return null
  const inDv = new DataView(ipPacket.buffer, ipPacket.byteOffset, ipPacket.byteLength)
  const rawTotal = inDv.getUint16(2)
  const totalLen = rawTotal || ipPacket.length
  if (totalLen < ihl || totalLen > ipPacket.length) return null

  const flagsFrag = inDv.getUint16(6)
  const df = (flagsFrag & 0x4000) !== 0
  if (totalLen > tunnelMtu && df) {
    return { kind: 'frag-needed', mtu: tunnelMtu }
  }

  const copy = new Uint8Array(ipPacket.subarray(0, totalLen))
  const dv = new DataView(copy.buffer)
  const origSrc = dv.getUint32(12)
  const proto = copy[9]!
  const fragOffset = (flagsFrag & 0x1fff) * 8

  dv.setUint16(2, totalLen)
  copy[8] = outboundTtl & 0xff
  dv.setUint32(12, tunnelIp)

  if (fragOffset === 0) {
    if (proto === PROTO_UDP && totalLen >= ihl + UDP_HEADER_LEN) {
      const udpCsum = dv.getUint16(ihl + 6)
      if (udpCsum !== 0) {
        dv.setUint16(ihl + 6, updateChecksum32(udpCsum, origSrc, tunnelIp, true))
      }
    } else if (proto === PROTO_TCP && totalLen >= ihl + 18) {
      const tcpCsum = dv.getUint16(ihl + 16)
      dv.setUint16(ihl + 16, updateChecksum32(tcpCsum, origSrc, tunnelIp, false))
    }
  }

  if (totalLen <= tunnelMtu) {
    dv.setUint16(10, 0)
    dv.setUint16(10, foldChecksum(sum16(copy, 0, ihl)))
    return { kind: 'packets', packets: [copy] }
  }

  const fragments = fragmentIpv4ForMtu(copy, ihl, totalLen, tunnelMtu)
  return fragments ? { kind: 'packets', packets: fragments } : null
}

/**
 * Rewrite an inbound tunnel IPv4 packet back to `guestIp`, updating outer L4 checksums and
 * inner quoted headers/checksums inside ICMP error payloads.
 */
export function rewriteInboundIpv4(raw: Uint8Array, tunnelIp: number, guestIp: number): Uint8Array | null {
  if (raw.length < IP_HEADER_LEN || raw[0]! >> 4 !== 4) return null
  const ihl = (raw[0]! & 0x0f) * 4
  if (ihl < IP_HEADER_LEN || ihl > raw.length) return null
  const inDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const rawTotal = inDv.getUint16(2)
  const totalLen = rawTotal || raw.length
  if (totalLen < ihl || totalLen > raw.length) return null
  if (inDv.getUint32(16) !== tunnelIp) return null

  const pkt = new Uint8Array(raw.subarray(0, totalLen))
  const dv = new DataView(pkt.buffer)
  dv.setUint32(16, guestIp)

  const flagsFrag = dv.getUint16(6)
  const mf = (flagsFrag & 0x2000) !== 0
  const fragOffset = (flagsFrag & 0x1fff) * 8
  const proto = pkt[9]!

  if (fragOffset === 0) {
    if (proto === PROTO_UDP && totalLen >= ihl + UDP_HEADER_LEN) {
      const udpCsum = dv.getUint16(ihl + 6)
      if (udpCsum !== 0) {
        dv.setUint16(ihl + 6, updateChecksum32(udpCsum, tunnelIp, guestIp, true))
      }
    } else if (proto === PROTO_TCP && totalLen >= ihl + 18) {
      const tcpCsum = dv.getUint16(ihl + 16)
      dv.setUint16(ihl + 16, updateChecksum32(tcpCsum, tunnelIp, guestIp, false))
    } else if (
      proto === PROTO_ICMP &&
      totalLen >= ihl + ICMP_HEADER_LEN + IP_HEADER_LEN &&
      isIcmpErrorType(pkt[ihl]!)
    ) {
      const qOff = ihl + ICMP_HEADER_LEN
      if (pkt[qOff]! >> 4 === 4) {
        const qIhl = (pkt[qOff]! & 0x0f) * 4
        if (qIhl >= IP_HEADER_LEN && qOff + qIhl <= totalLen && dv.getUint32(qOff + 12) === tunnelIp) {
          const beforeSum = mf ? sum16(pkt, qOff, totalLen - qOff) : 0
          dv.setUint32(qOff + 12, guestIp)
          const qFlagsFrag = dv.getUint16(qOff + 6)
          const qFragOff = (qFlagsFrag & 0x1fff) * 8
          const qProto = pkt[qOff + 9]!
          const qL4 = qOff + qIhl
          if (qFragOff === 0) {
            if (qProto === PROTO_UDP && qL4 + UDP_HEADER_LEN <= totalLen) {
              const qUdpCsum = dv.getUint16(qL4 + 6)
              if (qUdpCsum !== 0) {
                dv.setUint16(qL4 + 6, updateChecksum32(qUdpCsum, tunnelIp, guestIp, true))
              }
            } else if (qProto === PROTO_TCP && qL4 + 18 <= totalLen) {
              const qTcpCsum = dv.getUint16(qL4 + 16)
              dv.setUint16(qL4 + 16, updateChecksum32(qTcpCsum, tunnelIp, guestIp, false))
            }
          }
          dv.setUint16(qOff + 10, 0)
          dv.setUint16(qOff + 10, foldChecksum(sum16(pkt, qOff, qIhl)))

          if (!mf) {
            dv.setUint16(ihl + 2, 0)
            dv.setUint16(ihl + 2, foldChecksum(sum16(pkt, ihl, totalLen - ihl)))
          } else {
            const oldIcmpCsum = dv.getUint16(ihl + 2)
            const diffSum = (~oldIcmpCsum & 0xffff) + foldChecksum(beforeSum) + sum16(pkt, qOff, totalLen - qOff)
            dv.setUint16(ihl + 2, foldChecksum(diffSum))
          }
        }
      }
    }
  }

  dv.setUint16(10, 0)
  dv.setUint16(10, foldChecksum(sum16(pkt, 0, ihl)))
  return pkt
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
  private readonly ipTunnel?: IpTunnelTransport
  private readonly dnsUpstreams: string[]
  private readonly dnsTimeoutMs: number
  private readonly udpIdleTimeoutMs: number
  private readonly maxUdpSockets: number
  private readonly reassemblyTimeoutMs: number
  private readonly ipIdleTimeoutMs: number
  private readonly ipSignedOutRetryMs: number
  private readonly ipCapacityRetryMs: number
  private readonly ipUnavailableBaseRetryMs: number
  private readonly ipUnavailableMaxRetryMs: number

  private readonly udpNat = new Map<number, UdpNatEntry>()
  private udpReaperTimer: ReturnType<typeof setInterval> | null = null

  private dnsSock: UdpSocketHandle | null = null
  private dnsSockFailed = false
  private readonly pendingDns = new Map<number, PendingDnsQuery>()

  private activeTunnel: IpTunnelHandle | null = null
  private activeTunnelIp = 0
  private ipOpening = false
  private ipOpenEpoch = 0
  private ipIdleTimer: ReturnType<typeof setTimeout> | null = null
  private ipBlockedReason: IpTunnelErrorCode | null = null
  private ipRetryAfter = 0
  private ipUnavailableBackoffMs = 0
  private readonly ipPendingQueue: PendingIpPacket[] = []
  private ipPendingBytes = 0
  private readonly tunnelUdpPorts = new Map<number, number>()
  private readonly tunnelUdpFragPeers = new Map<string, number>()
  private readonly tunnelIcmpEchoIds = new Map<number, number>()
  private readonly tunnelIcmpFragPeers = new Map<string, number>()
  private readonly tunnelRawProtos = new Map<number, number>()

  private readonly reassembly = new Map<string, ReassemblyEntry>()
  private reassemblyBytes = 0
  private closed = false

  constructor(opts: FknNetStackOptions) {
    super({ ...opts, mtu: opts.mtu ?? DEFAULT_MTU })
    this.udpTransport = opts.udp
    this.icmpTransport = opts.icmp
    this.ipTunnel = opts.ipTunnel
    this.dnsUpstreams = (opts.dnsUpstreams ?? ['1.1.1.1', '8.8.8.8']).map(normalizeIpv4Text)
    this.dnsTimeoutMs = opts.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS
    this.udpIdleTimeoutMs = opts.udpIdleTimeoutMs ?? DEFAULT_UDP_IDLE_TIMEOUT_MS
    this.maxUdpSockets = Math.max(1, opts.maxUdpSockets ?? DEFAULT_MAX_UDP_SOCKETS)
    this.reassemblyTimeoutMs = opts.reassemblyTimeoutMs ?? DEFAULT_REASSEMBLY_TIMEOUT_MS
    this.ipIdleTimeoutMs = opts.ipIdleTimeoutMs ?? DEFAULT_IP_IDLE_TIMEOUT_MS
    this.ipSignedOutRetryMs = opts.ipSignedOutRetryMs ?? DEFAULT_IP_SIGNED_OUT_RETRY_MS
    this.ipCapacityRetryMs = opts.ipCapacityRetryMs ?? DEFAULT_IP_CAPACITY_RETRY_MS
    this.ipUnavailableBaseRetryMs = opts.ipUnavailableBaseRetryMs ?? DEFAULT_IP_UNAVAILABLE_BASE_RETRY_MS
    this.ipUnavailableMaxRetryMs = opts.ipUnavailableMaxRetryMs ?? DEFAULT_IP_UNAVAILABLE_MAX_RETRY_MS
  }

  /** Notify the stack that the FKN account session signed in or signed out. */
  onAccountChanged(signedIn: boolean): void {
    if (this.closed) return
    if (signedIn) {
      if (this.ipBlockedReason === 'signed-out') {
        this.ipBlockedReason = null
        this.ipRetryAfter = 0
        this.ipUnavailableBackoffMs = 0
      }
      return
    }
    this.ipOpenEpoch += 1
    this.ipOpening = false
    this.closeActiveIpTunnel()
    this.drainIpPendingWithFallback()
    if (this.ipRetryAfter !== Infinity) {
      this.ipBlockedReason = 'signed-out'
      this.ipRetryAfter = Date.now() + this.ipSignedOutRetryMs
    }
  }

  /** Inspect the current lifecycle state of the on-demand IP packet tunnel. */
  getIpTunnelStatus(): IpTunnelStatus {
    if (!this.ipTunnel) {
      return { state: 'disabled', ipv4: null, mtu: null, blockedReason: null }
    }
    if (this.activeTunnel) {
      return { state: 'open', ipv4: this.activeTunnel.ipv4, mtu: this.activeTunnel.mtu, blockedReason: null }
    }
    if (this.ipOpening) {
      return { state: 'opening', ipv4: null, mtu: null, blockedReason: null }
    }
    if (this.ipBlockedReason !== null && (this.ipRetryAfter === Infinity || this.ipRetryAfter > Date.now())) {
      return { state: 'blocked', ipv4: null, mtu: null, blockedReason: this.ipBlockedReason }
    }
    return { state: 'idle', ipv4: null, mtu: null, blockedReason: null }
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

    this.ipOpenEpoch += 1
    this.ipOpening = false
    this.closeActiveIpTunnel()
    this.ipPendingQueue.length = 0
    this.ipPendingBytes = 0
    this.tunnelUdpPorts.clear()
    this.tunnelUdpFragPeers.clear()
    this.tunnelIcmpEchoIds.clear()
    this.tunnelIcmpFragPeers.clear()
    this.tunnelRawProtos.clear()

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
      this.handleUdp(f, dv, src, dst, l4, end, ttl, outboundTtl)
    } else if (proto === PROTO_ICMP) {
      this.handleIcmp(f, dv, src, dst, l4, end, outboundTtl)
    } else if (!isBroadcastIp(dst, this.net, this.mask) && !isMulticastIp(dst)) {
      if (routedUnicast && src === this.guest && this.canUseIpTunnel()) {
        const canErr = this.canSendIcmpError(f, dv, l4, end, src, dst)
        const quote = canErr ? f.slice(ETH_HEADER_LEN, Math.min(end, l4 + 8)) : null
        this.sendViaIpTunnel(f, src, dst, l4, end, outboundTtl, () => {
          if (quote) {
            this.emitIcmpErrorFromQuote(this.gw, src, ICMP_DEST_UNREACH, 2, quote)
          }
        })
        return
      }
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
    guestTtl: number,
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

    if (guestTtl < DEFAULT_TTL && src === this.guest && this.canUseIpTunnel()) {
      const payloadCopy = payload.slice()
      const quoteCopy = f.slice(ETH_HEADER_LEN, Math.min(end, l4 + UDP_HEADER_LEN))
      this.sendViaIpTunnel(f, src, dst, l4, end, outboundTtl, () => {
        this.sendUdpToNat(sport, dst, dport, outboundTtl, payloadCopy, quoteCopy, src)
      })
      return
    }

    this.sendUdpToNat(sport, dst, dport, outboundTtl, payload.slice(), f.slice(ETH_HEADER_LEN, Math.min(end, l4 + UDP_HEADER_LEN)), src)
  }

  private sendUdpToNat(
    sport: number,
    dst: number,
    dport: number,
    outboundTtl: number,
    payload: Uint8Array,
    quote: Uint8Array,
    src: number,
  ): void {
    if (!this.udpTransport) {
      this.emitIcmpErrorFromQuote(dst, src, ICMP_DEST_UNREACH, 3, quote)
      return
    }

    const entry = this.getOrCreateUdpNat(sport)
    if (!entry) return
    entry.lastActive = Date.now()
    entry.lastQuote = quote
    entry.lastQuoteSrc = src
    if (outboundTtl !== entry.lastTtl) {
      entry.lastTtl = outboundTtl
      entry.handle.setTTL?.(outboundTtl)
    }
    entry.handle.send(payload, dport, ip4str(dst))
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
    if (this.closed) return
    const q = pending.questionBytes
    const qtype = (q[q.length - 4]! << 8) | q[q.length - 3]!
    const qclass = (q[q.length - 2]! << 8) | q[q.length - 1]!
    // The base resolver answers A through backend.lookup and AAAA with no records (the guest has no IPv6). SERVFAIL
    // on AAAA would fail musl's getaddrinfo even when A resolves; on any other type it makes the guest retry.
    if (qclass === 1 && (qtype === 1 || qtype === 28)) {
      // super.dnsQuery() increments stats.dns itself, so undo our earlier count first.
      this.stats.dns = Math.max(0, this.stats.dns - 1)
      void super.dnsQuery(pending.origQuery, pending.src, pending.sport, pending.dst)
      return
    }
    const reply = pending.origQuery.slice(0, 12 + q.length)
    reply[2] = 0x80 | (reply[2]! & 0x01)
    reply[3] = 0x82
    reply.fill(0, 6, 12)
    this.sendUdp(pending.dst, 53, pending.src, pending.sport, reply)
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

    if (type === ICMP_ECHO_REQUEST && code === 0 && (dst === this.gw || dst === this.dns || dst === this.guest)) {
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
      if (type === ICMP_ECHO_REQUEST && code === 0) {
        this.emitIcmpError(f, dv, l4, end, this.gw, src, dst, ICMP_DEST_UNREACH, 1)
      }
      return
    }

    if (isIcmpErrorType(type)) return

    if (src === this.guest && this.canUseIpTunnel()) {
      const fallbackFrame = f.slice(0, end)
      const fallbackL4 = l4
      const fallbackEnd = end
      this.sendViaIpTunnel(f, src, dst, l4, end, outboundTtl, () => {
        const fdv = new DataView(fallbackFrame.buffer)
        this.handleIcmpFallback(fallbackFrame, fdv, src, dst, fallbackL4, fallbackEnd, outboundTtl)
      })
      return
    }

    this.handleIcmpFallback(f, dv, src, dst, l4, end, outboundTtl)
  }

  private handleIcmpFallback(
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

  private canUseIpTunnel(): boolean {
    if (!this.ipTunnel || this.closed) return false
    if (this.activeTunnel) return true
    if (this.ipRetryAfter === Infinity) return false
    if (this.ipRetryAfter > Date.now()) return false
    return true
  }

  private sendViaIpTunnel(
    f: Uint8Array,
    src: number,
    dst: number,
    l4: number,
    end: number,
    outboundTtl: number,
    fallback: () => void,
  ): void {
    const packet = f.slice(ETH_HEADER_LEN, end)
    const relL4 = l4 - ETH_HEADER_LEN
    if (this.activeTunnel) {
      this.transmitOnActiveTunnel({ packet, src, dst, l4: relL4, ttl: outboundTtl, fallback })
      return
    }
    while (
      this.ipPendingQueue.length >= MAX_PENDING_IP_PACKETS ||
      (this.ipPendingQueue.length > 0 && this.ipPendingBytes + packet.byteLength > MAX_PENDING_IP_BYTES)
    ) {
      const dropped = this.ipPendingQueue.shift()!
      this.ipPendingBytes -= dropped.packet.byteLength
    }
    this.ipPendingQueue.push({ packet, src, dst, l4: relL4, ttl: outboundTtl, fallback })
    this.ipPendingBytes += packet.byteLength
    this.ensureIpTunnelOpen()
  }

  private recordTunnelTuple(packet: Uint8Array, l4: number): void {
    if (l4 >= packet.length) return
    const proto = packet[9]!
    const expiresAt = Date.now() + TUNNEL_FLOW_TTL_MS
    if (proto === PROTO_ICMP && packet.length >= l4 + ICMP_HEADER_LEN) {
      if (packet[l4]! === ICMP_ECHO_REQUEST && packet[l4 + 1]! === 0) {
        const echoId = (packet[l4 + 4]! << 8) | packet[l4 + 5]!
        this.setBoundedExpiry(this.tunnelIcmpEchoIds, echoId, expiresAt)
      }
    } else if (proto === PROTO_UDP && packet.length >= l4 + UDP_HEADER_LEN) {
      const sport = (packet[l4]! << 8) | packet[l4 + 1]!
      this.setBoundedExpiry(this.tunnelUdpPorts, sport, expiresAt)
    } else if (proto !== PROTO_ICMP && proto !== PROTO_TCP) {
      this.setBoundedExpiry(this.tunnelRawProtos, proto, expiresAt)
    }
  }

  private setBoundedExpiry<K>(map: Map<K, number>, key: K, expiresAt: number): void {
    const now = Date.now()
    if (map.has(key)) {
      map.delete(key)
    } else if (map.size >= MAX_TUNNEL_FLOWS) {
      for (const [k, exp] of map.entries()) {
        if (exp <= now || map.size >= MAX_TUNNEL_FLOWS) {
          map.delete(k)
        } else {
          break
        }
      }
    }
    map.set(key, expiresAt)
  }

  private hasUnexpired<K>(map: Map<K, number>, key: K): boolean {
    const exp = map.get(key)
    if (exp === undefined) return false
    if (exp <= Date.now()) {
      map.delete(key)
      return false
    }
    return true
  }

  private transmitOnActiveTunnel(item: PendingIpPacket): void {
    const tunnel = this.activeTunnel
    if (!tunnel) return
    this.resetIpIdleTimer()
    this.recordTunnelTuple(item.packet, item.l4)
    const res = rewriteOutboundIpv4(item.packet, item.ttl, this.activeTunnelIp, tunnel.mtu)
    if (!res) return
    if (res.kind === 'frag-needed') {
      const pdv = new DataView(item.packet.buffer, item.packet.byteOffset, item.packet.byteLength)
      if ((pdv.getUint16(6) & 0x1fff) === 0) {
        const quote = item.packet.subarray(0, Math.min(item.packet.length, item.l4 + 8))
        this.emitIcmpErrorFromQuote(this.gw, item.src, ICMP_DEST_UNREACH, 4, quote, res.mtu)
      }
      return
    }
    for (const outPkt of res.packets) {
      tunnel.send(outPkt)
    }
  }

  private ensureIpTunnelOpen(): void {
    if (this.activeTunnel || this.ipOpening || !this.ipTunnel || this.closed) return
    const epoch = ++this.ipOpenEpoch
    this.ipOpening = true
    void (async () => {
      let tunnel: IpTunnelHandle
      try {
        tunnel = await this.ipTunnel!.openTunnel()
      } catch (err: unknown) {
        if (epoch === this.ipOpenEpoch) this.ipOpening = false
        if (this.closed || epoch !== this.ipOpenEpoch) return
        this.handleIpOpenFailure(err)
        this.drainIpPendingWithFallback()
        return
      }

      if (epoch === this.ipOpenEpoch) this.ipOpening = false
      if (this.closed || epoch !== this.ipOpenEpoch) {
        void tunnel.close().catch(() => {})
        return
      }

      const tunnelIp = parseIpv4String(tunnel.ipv4)
      if (tunnelIp === null || !Number.isFinite(tunnel.mtu) || tunnel.mtu < MIN_TUNNEL_MTU) {
        void tunnel.close().catch(() => {})
        this.handleIpOpenFailure(Object.assign(new Error('invalid tunnel parameters'), { code: 'unavailable' }))
        this.drainIpPendingWithFallback()
        return
      }

      this.activeTunnel = tunnel
      this.activeTunnelIp = tunnelIp
      this.ipBlockedReason = null
      this.ipRetryAfter = 0
      this.ipUnavailableBackoffMs = 0
      this.log?.(`[net] ip tunnel opened (${tunnel.ipv4}, mtu ${tunnel.mtu})`)

      void tunnel.closed.then((end) => {
        if (this.activeTunnel !== tunnel) return
        this.clearIpIdleTimer()
        this.activeTunnel = null
        this.activeTunnelIp = 0
        if (this.closed) return
        const reason = end?.reason
        if (reason === 'signed-out') {
          this.ipBlockedReason = 'signed-out'
          this.ipRetryAfter = Date.now() + this.ipSignedOutRetryMs
        } else if (reason === 'unavailable') {
          this.recordUnavailableBackoff()
        } else {
          this.ipBlockedReason = null
          this.ipRetryAfter = 0
          this.ipUnavailableBackoffMs = 0
        }
      })

      this.pumpIpReadable(tunnel, tunnelIp)
      this.resetIpIdleTimer()
      const queued = this.ipPendingQueue.splice(0)
      this.ipPendingBytes = 0
      for (const item of queued) {
        if (!this.activeTunnel || this.closed) break
        this.transmitOnActiveTunnel(item)
      }
    })()
  }

  private pumpIpReadable(tunnel: IpTunnelHandle, tunnelIp: number): void {
    const reader = tunnel.readable.getReader()
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done || this.closed || this.activeTunnel !== tunnel) break
          if (value && value.byteLength > 0) {
            this.handleInboundIpPacket(value, tunnelIp)
          }
        }
      } catch {
      } finally {
        try {
          reader.releaseLock()
        } catch {}
      }
    })()
  }

  private handleInboundIpPacket(raw: Uint8Array, tunnelIp: number): void {
    if (raw.length < IP_HEADER_LEN || raw[0]! >> 4 !== 4) return
    const ihl = (raw[0]! & 0x0f) * 4
    if (ihl < IP_HEADER_LEN || ihl > raw.length) return
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const rawTotal = dv.getUint16(2)
    const totalLen = rawTotal || raw.length
    if (totalLen < ihl || totalLen > raw.length) return

    const src = dv.getUint32(12)
    const dst = dv.getUint32(16)
    if (dst !== tunnelIp) return
    if (
      src === this.guest ||
      src === this.gw ||
      src === this.dns ||
      src === tunnelIp ||
      isLocalSubnet(src, this.net, this.mask) ||
      isLoopbackIp(src) ||
      isUnspecifiedIp(src) ||
      isMulticastIp(src) ||
      isBroadcastIp(src, this.net, this.mask)
    ) {
      return
    }

    const flagsFrag = dv.getUint16(6)
    const mf = (flagsFrag & 0x2000) !== 0
    const fragOffset = (flagsFrag & 0x1fff) * 8
    const ipId = dv.getUint16(4)
    const proto = raw[9]!

    if (proto === PROTO_TCP) return
    if (proto === PROTO_ICMP) {
      if (fragOffset === 0) {
        if (totalLen < ihl + ICMP_HEADER_LEN) return
        const icmpType = raw[ihl]!
        const icmpCode = raw[ihl + 1]!
        const allowed =
          isIcmpErrorType(icmpType) ||
          (icmpType === ICMP_ECHO_REPLY &&
            icmpCode === 0 &&
            this.hasUnexpired(this.tunnelIcmpEchoIds, dv.getUint16(ihl + 4)))
        if (!allowed) return
        if (mf) {
          this.setBoundedExpiry(this.tunnelIcmpFragPeers, `${src}:${ipId}`, Date.now() + TUNNEL_FLOW_TTL_MS)
        }
      } else if (!this.hasUnexpired(this.tunnelIcmpFragPeers, `${src}:${ipId}`)) {
        return
      }
    } else if (proto === PROTO_UDP) {
      if (fragOffset === 0) {
        if (totalLen < ihl + UDP_HEADER_LEN) return
        const dport = dv.getUint16(ihl + 2)
        if (!this.hasUnexpired(this.tunnelUdpPorts, dport)) return
        if (mf) {
          this.setBoundedExpiry(this.tunnelUdpFragPeers, `${src}:${ipId}`, Date.now() + TUNNEL_FLOW_TTL_MS)
        }
      } else if (!this.hasUnexpired(this.tunnelUdpFragPeers, `${src}:${ipId}`)) {
        return
      }
    } else if (!this.hasUnexpired(this.tunnelRawProtos, proto)) {
      return
    }

    const rewritten = rewriteInboundIpv4(raw, tunnelIp, this.guest)
    if (!rewritten) return
    this.emitRawIpv4Packet(rewritten)
  }

  private emitRawIpv4Packet(ipPkt: Uint8Array): void {
    const guestMtu = this.mtu ?? DEFAULT_MTU
    if (ipPkt.length <= guestMtu || (ipPkt[6]! & 0x40) !== 0) {
      const frame = new Uint8Array(ETH_HEADER_LEN + ipPkt.length)
      frame.set(this.guestMac, 0)
      frame.set(this.gwMac, 6)
      frame[12] = 0x08
      frame[13] = 0x00
      frame.set(ipPkt, ETH_HEADER_LEN)
      this.emit(frame)
      return
    }

    const ihl = (ipPkt[0]! & 0x0f) * 4
    const fragments = fragmentIpv4ForMtu(ipPkt, ihl, ipPkt.length, guestMtu)
    if (!fragments) return
    for (const frag of fragments) {
      const frame = new Uint8Array(ETH_HEADER_LEN + frag.length)
      frame.set(this.guestMac, 0)
      frame.set(this.gwMac, 6)
      frame[12] = 0x08
      frame[13] = 0x00
      frame.set(frag, ETH_HEADER_LEN)
      this.emit(frame)
    }
  }

  private handleIpOpenFailure(err: unknown): void {
    const rawCode = (err as { code?: unknown } | null)?.code
    const code: IpTunnelErrorCode =
      typeof rawCode === 'string' && IP_ERROR_CODES.has(rawCode as IpTunnelErrorCode)
        ? (rawCode as IpTunnelErrorCode)
        : 'unavailable'
    if (code === 'denied' || code === 'unsupported') {
      this.ipBlockedReason = code
      this.ipRetryAfter = Infinity
    } else if (code === 'signed-out') {
      this.ipBlockedReason = 'signed-out'
      this.ipRetryAfter = Date.now() + this.ipSignedOutRetryMs
    } else if (code === 'capacity') {
      this.ipBlockedReason = 'capacity'
      this.ipRetryAfter = Date.now() + this.ipCapacityRetryMs
    } else {
      this.recordUnavailableBackoff()
    }
    this.log?.(`[net] ip tunnel unavailable (${code}): ${err instanceof Error ? err.message : String(err)}`)
  }

  private recordUnavailableBackoff(): void {
    const delay =
      this.ipUnavailableBackoffMs > 0
        ? Math.min(this.ipUnavailableMaxRetryMs, this.ipUnavailableBackoffMs * 2)
        : this.ipUnavailableBaseRetryMs
    this.ipUnavailableBackoffMs = delay
    this.ipBlockedReason = 'unavailable'
    this.ipRetryAfter = Date.now() + delay
  }

  private drainIpPendingWithFallback(): void {
    const queued = this.ipPendingQueue.splice(0)
    this.ipPendingBytes = 0
    for (const item of queued) {
      try {
        item.fallback()
      } catch {}
    }
  }

  private resetIpIdleTimer(): void {
    this.clearIpIdleTimer()
    if (this.closed || !this.activeTunnel) return
    this.ipIdleTimer = setTimeout(() => {
      this.ipIdleTimer = null
      this.closeActiveIpTunnel()
    }, this.ipIdleTimeoutMs)
    if (typeof (this.ipIdleTimer as { unref?: () => void }).unref === 'function') {
      ;(this.ipIdleTimer as { unref: () => void }).unref()
    }
  }

  private clearIpIdleTimer(): void {
    if (this.ipIdleTimer !== null) {
      clearTimeout(this.ipIdleTimer)
      this.ipIdleTimer = null
    }
  }

  private closeActiveIpTunnel(): void {
    this.clearIpIdleTimer()
    const tunnel = this.activeTunnel
    if (!tunnel) return
    this.activeTunnel = null
    this.activeTunnelIp = 0
    void tunnel.close().catch(() => {})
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
