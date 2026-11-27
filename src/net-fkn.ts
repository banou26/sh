import { lookup as dnsLookup } from '@fkn/lib/dns'
import * as net from '@fkn/lib/net'
import type { NetBackend, NetConnection, NetConnectionEvents } from 'unkernel/web'

const textEncoder = new TextEncoder()

let warmPromise: Promise<void> | null = null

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

export function createFknNetBackend(): NetBackend {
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
      const sock = net.connect({ host: addr.host, port: addr.port })
      let closed = false
      let buffered = 0
      let lastErr: Error | null = null

      const closeOnce = (err: Error | null): void => {
        if (closed) return
        closed = true
        active.delete(conn)
        ev.onClose(err)
      }

      const conn: NetConnection = {
        write(data: Uint8Array): void {
          if (closed) return
          // Copy out of guest WASM memory before queuing into async socket streams.
          const copy = new Uint8Array(data)
          buffered += copy.byteLength
          sock.write(copy, (err) => {
            buffered = Math.max(0, buffered - copy.byteLength)
            if (err) {
              lastErr = err instanceof Error ? err : new Error(String(err))
              closeOnce(lastErr)
              return
            }
            if (!closed && buffered === 0) {
              ev.onDrain()
            }
          })
        },

        end(): void {
          if (!closed) {
            sock.end()
          }
        },

        destroy(): void {
          if (closed) return
          closed = true
          active.delete(conn)
          sock.destroy()
        },

        pause(): void {
          if (!closed) {
            sock.pause()
          }
        },

        resume(): void {
          if (!closed) {
            sock.resume()
          }
        },

        get buffered(): number {
          return buffered
        },
      }

      active.add(conn)

      sock.on('connect', () => {
        if (!closed) ev.onConnect()
      })

      sock.on('data', (chunk: Uint8Array | string) => {
        if (closed) return
        const u8 =
          chunk instanceof Uint8Array
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : textEncoder.encode(String(chunk))
        ev.onData(u8)
      })

      sock.on('end', () => {
        if (!closed) ev.onEnd()
      })

      sock.on('drain', () => {
        if (!closed && buffered === 0) ev.onDrain()
      })

      // @fkn/lib/net emits 'error' without 'close' on refused connects.
      sock.on('error', (err: Error) => {
        lastErr = err instanceof Error ? err : new Error(String(err))
        closeOnce(lastErr)
      })

      sock.on('close', () => {
        closeOnce(lastErr)
      })

      return conn
    },

    close(): void {
      for (const conn of [...active]) {
        conn.destroy()
      }
      active.clear()
    },
  }
}
