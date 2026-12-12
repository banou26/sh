import * as dgram from '@fkn/lib/dgram'
import { lookup as dnsLookup } from '@fkn/lib/dns'
import { openTunnel } from '@fkn/lib/ip'
import * as net from '@fkn/lib/net'
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'

import {
  DNS_TCP_SENTINEL,
  FknNetStack,
  type IpTunnelTransport,
  type UdpSocketEvents,
  type UdpSocketHandle,
  type UdpTransport,
} from './net-stack.ts'

const textEncoder = new TextEncoder()
const DEFAULT_DNS_UPSTREAMS = ['1.1.1.1', '8.8.8.8'] as const
const MAX_PRELISTEN_PACKETS = 64
const MAX_PRELISTEN_BYTES = 256 * 1024

let warmPromise: Promise<void> | null = null

/** Pre-warm the FKN broker/data-plane connection so early guest lookups do not stall on Safari fallback timers. */
export function warmFknDataPlane(): Promise<void> {
  if (!warmPromise) {
    warmPromise = dnsLookup('127.0.0.1', { family: 4 })
      .then(() => undefined)
      .catch((err) => {
        warmPromise = null
        throw err
      })
  }
  return warmPromise
}

function refusedTcp(ev: NetConnectionEvents, message: string): NetConnection {
  let destroyed = false
  queueMicrotask(() => {
    if (!destroyed) ev.onClose(new Error(message))
  })
  return {
    write() {},
    end() {},
    destroy() {
      destroyed = true
    },
    pause() {},
    resume() {},
    buffered: 0,
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function connectTcpWithFailover(
  targets: readonly { host: string; port: number }[],
  ev: NetConnectionEvents,
  active: Set<NetConnection>,
): NetConnection {
  let closed = false
  let connected = false
  let paused = false
  let endedByGuest = false
  let buffered = 0
  let lastErr: Error | null = null
  let attemptIdx = 0
  let sock = net.connect({ host: targets[0]!.host, port: targets[0]!.port, allowHalfOpen: true })

  const closeOnce = (err: Error | null): void => {
    if (closed) return
    closed = true
    active.delete(conn)
    ev.onClose(err)
  }

  const attachSocket = (targetSock: ReturnType<typeof net.connect>, idx: number): void => {
    let activeAttempt = true

    targetSock.on('connect', () => {
      if (closed || !activeAttempt) return
      connected = true
      if (paused) targetSock.pause()
      if (endedByGuest) targetSock.end()
      ev.onConnect()
    })

    targetSock.on('data', (chunk: Uint8Array | string) => {
      if (closed || !activeAttempt) return
      const u8 =
        chunk instanceof Uint8Array
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : textEncoder.encode(String(chunk))
      ev.onData(u8)
    })

    targetSock.on('end', () => {
      if (closed || !activeAttempt) return
      ev.onEnd()
    })

    targetSock.on('drain', () => {
      if (closed || !activeAttempt) return
      if (buffered === 0) ev.onDrain()
    })

    const handleFailure = (err: Error | null): void => {
      if (closed || !activeAttempt) return
      activeAttempt = false
      if (!connected && idx + 1 < targets.length) {
        const nextIdx = idx + 1
        attemptIdx = nextIdx
        lastErr = null
        try {
          targetSock.destroy()
        } catch {}
        sock = net.connect({ host: targets[nextIdx]!.host, port: targets[nextIdx]!.port, allowHalfOpen: true })
        attachSocket(sock, nextIdx)
        return
      }
      closeOnce(err)
    }

    // @fkn/lib/net emits 'error' without 'close' on refused connects.
    targetSock.on('error', (err: Error) => {
      lastErr = toError(err)
      handleFailure(lastErr)
    })

    targetSock.on('close', () => {
      handleFailure(lastErr)
    })
  }

  const conn: NetConnection = {
    write(data: Uint8Array): void {
      if (closed) return
      // Copy out of guest WASM memory before queuing into async socket streams.
      const copy = new Uint8Array(data)
      buffered += copy.byteLength
      const currentAttempt = attemptIdx
      sock.write(copy, (err) => {
        buffered = Math.max(0, buffered - copy.byteLength)
        if (currentAttempt !== attemptIdx || closed) return
        if (err) {
          lastErr = toError(err)
          closeOnce(lastErr)
          return
        }
        if (buffered === 0) {
          ev.onDrain()
        }
      })
    },

    end(): void {
      if (closed) return
      endedByGuest = true
      sock.end()
    },

    destroy(): void {
      if (closed) return
      closed = true
      active.delete(conn)
      // unkernel's TcpConn calls destroy() right after end() once both sides are done: a plain destroy would drop the
      // writes still in flight and the FIN.
      if (endedByGuest) sock.destroySoon()
      else sock.destroy()
    },

    pause(): void {
      if (closed) return
      paused = true
      sock.pause()
    },

    resume(): void {
      if (closed) return
      paused = false
      sock.resume()
    },

    get buffered(): number {
      return buffered
    },
  }

  active.add(conn)
  attachSocket(sock, 0)
  return conn
}

/** Create the FKN-backed `NetBackend` for `NetStack` / `FknNetStack`. */
export function createFknNetBackend(dnsUpstreams: readonly string[] = DEFAULT_DNS_UPSTREAMS): NetBackend {
  const active = new Set<NetConnection>()
  void warmFknDataPlane().catch(() => {})

  return {
    async lookup(name: string): Promise<string[]> {
      const records = await dnsLookup(name, { all: true, family: 4 })
      if (!records || records.length === 0) {
        const err = new Error(`getaddrinfo ENOTFOUND ${name}`) as Error & { code: string }
        err.code = 'ENOTFOUND'
        throw err
      }
      return records.map((r) => r.address)
    },

    connect(addr: { host: string; port: number }, ev: NetConnectionEvents): NetConnection {
      if (addr.host === DNS_TCP_SENTINEL) {
        if (addr.port !== 53 || dnsUpstreams.length === 0) {
          return refusedTcp(ev, `ECONNREFUSED ${addr.host}:${addr.port}`)
        }
        return connectTcpWithFailover(
          dnsUpstreams.map((host) => ({ host, port: 53 })),
          ev,
          active,
        )
      }
      return connectTcpWithFailover([addr], ev, active)
    },

    close(): void {
      for (const conn of [...active]) {
        conn.destroy()
      }
      active.clear()
    },
  }
}

/** Create a `UdpTransport` backed by real WebVPN UDP sockets via `@fkn/lib/dgram`. */
export function createFknUdpTransport(log?: (msg: string) => void): UdpTransport {
  const active = new Set<UdpSocketHandle>()

  return {
    createSocket(ev: UdpSocketEvents): UdpSocketHandle {
      // @fkn/lib/dgram requires an explicit options object rather than a string-only shortcut.
      const sock = dgram.createSocket({ type: 'udp4' })
      let bound = false
      let closed = false
      let pendingTtl: number | null = null
      let pendingBytes = 0
      const pendingSends: Array<{ payload: Uint8Array; port: number; address: string }> = []

      const finalizeClose = (): void => {
        if (closed) return
        closed = true
        pendingSends.length = 0
        pendingBytes = 0
        active.delete(handle)
        ev.onClose()
      }

      const sendImmediate = (payload: Uint8Array, port: number, address: string): void => {
        if (closed) return
        sock.send(payload, port, address, (err) => {
          if (err && !closed) {
            ev.onError(toError(err))
          }
        })
      }

      sock.on('listening', () => {
        if (closed) {
          try {
            sock.close()
          } catch {}
          return
        }
        bound = true
        if (pendingTtl !== null) {
          const ttl = pendingTtl
          pendingTtl = null
          try {
            sock.setTTL(ttl)
          } catch {}
        }
        for (const item of pendingSends.splice(0)) {
          sendImmediate(item.payload, item.port, item.address)
        }
        pendingBytes = 0
      })

      sock.on('message', (msg, rinfo) => {
        if (closed) return
        const view = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength)
        ev.onMessage(view, rinfo.address, rinfo.port)
      })

      sock.on('error', (err) => {
        if (closed) return
        ev.onError(toError(err))
        // When bind() fails before 'listening', @fkn/lib/dgram emits 'error' without 'close'.
        if (!bound) {
          try {
            sock.close()
          } catch {}
          finalizeClose()
        }
      })

      sock.on('close', () => {
        finalizeClose()
      })

      const handle: UdpSocketHandle = {
        send(payload: Uint8Array, port: number, address: string): void {
          if (closed) return
          if (bound) {
            sendImmediate(payload, port, address)
            return
          }
          while (
            pendingSends.length >= MAX_PRELISTEN_PACKETS ||
            (pendingSends.length > 0 && pendingBytes + payload.byteLength > MAX_PRELISTEN_BYTES)
          ) {
            const dropped = pendingSends.shift()!
            pendingBytes -= dropped.payload.byteLength
          }
          pendingSends.push({ payload, port, address })
          pendingBytes += payload.byteLength
        },

        setTTL(ttl: number): void {
          if (closed) return
          if (!bound) {
            pendingTtl = ttl
            return
          }
          // @fkn/lib/dgram sends setOption over broker RPC while IP sends use the data port, so ordering is best-effort.
          sock.setTTL(ttl)
        },

        close(): void {
          if (closed) return
          closed = true
          pendingSends.length = 0
          pendingBytes = 0
          active.delete(handle)
          try {
            sock.close()
          } catch (err: unknown) {
            log?.(`[net] udp close error: ${toError(err).message}`)
          }
        },
      }

      active.add(handle)
      sock.bind(0, '0.0.0.0')
      return handle
    },

    close(): void {
      for (const handle of [...active]) {
        handle.close()
      }
      active.clear()
    },
  }
}

/** Create an `IpTunnelTransport` backed by `@fkn/lib/ip`'s on-demand WebVPN IPv4 tunnel. */
export function createFknIpTunnelTransport(): IpTunnelTransport {
  return {
    openTunnel: () => openTunnel(),
  }
}

/** Build the complete `FknNetStack` wired with FKN WebVPN TCP, UDP, DNS, and IP transports. */
export function createFknNetStack(opts: { log?: (msg: string) => void } = {}): FknNetStack {
  return new FknNetStack({
    backend: createFknNetBackend(DEFAULT_DNS_UPSTREAMS),
    udp: createFknUdpTransport(opts.log),
    ipTunnel: createFknIpTunnelTransport(),
    dnsUpstreams: DEFAULT_DNS_UPSTREAMS,
    log: opts.log,
  })
}
