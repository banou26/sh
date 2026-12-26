import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  kernels: [] as Array<unknown>,
  events: [] as string[],
  pageFolder: null as { releaseOpenHandles: () => void } | null,
}))

vi.mock('unkernel/web', async () => {
  const { MemoryFs } = await vi.importActual<typeof import('unkernel/node')>('unkernel/node')
  return {
    BaseDisk: class {},
    MemoryFs,
    checkSupport: async () => ({ ok: true, problems: [] }),
    createKernel: async (opts: { mounts?: Record<string, unknown> }) => {
      const folder = opts.mounts?.['/home/user/pages'] as { releaseOpenHandles?: () => void } | undefined
      if (folder?.releaseOpenHandles) {
        h.pageFolder = folder as { releaseOpenHandles: () => void }
      }
      const next = h.kernels.shift()
      if (!next) throw new Error('No fake kernel queued')
      return next
    },
  }
})
vi.mock('../src/guest-init.ts', () => ({
  GUEST_MACHINE: { memoryMiB: 512, zram: true },
  initGuestEnvironment: async () => {},
}))
vi.mock('../src/net-fkn.ts', () => ({
  createFknNetStack: () => ({ close: () => {}, onAccountChanged: () => {} }),
}))
vi.mock('../src/opfs-store.ts', () => ({ OpfsStore: class {} }))
vi.mock('../src/workspace-fs.ts', () => ({
  createWorkspaceEngine: () => ({
    hydrate: async () => {},
    flush: async () => {
      h.events.push('flush')
      return { manifest: { v: 1, updatedAt: 0, entries: {} }, revision: 1 }
    },
    dispose: () => {
      h.events.push('dispose')
    },
  }),
}))

async function loadPackageWorker() {
  vi.resetModules()
  h.events.length = 0
  h.kernels.length = 0
  h.pageFolder = null
  const posted: Array<Record<string, unknown>> = []
  let onMessage: (ev: { data: unknown }) => void = () => {}
  vi.stubGlobal('self', {
    postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    addEventListener: (_type: string, fn: typeof onMessage) => {
      onMessage = fn
    },
  })
  await import('../src/package/vm.worker.ts')
  let nextId = 1
  return {
    posted,
    send: (msg: Record<string, unknown>) => onMessage({ data: msg }),
    rpc: async (msg: Record<string, unknown>) => {
      const id = nextId++
      onMessage({ data: { ...msg, type: 'rpc', id } })
      let result: Record<string, unknown> | undefined
      await vi.waitFor(() => {
        result = posted.find((m) => m.type === 'rpc:result' && m.id === id)
        expect(result).toBeDefined()
      })
      return result!
    },
  }
}

function makeFakeKernel(label: string, onEnd?: () => void) {
  const close = vi.fn(() => {
    h.events.push(`${label}:pty-close`)
  })
  const stop = vi.fn(async (reason?: { reason?: string }) => {
    h.events.push(`${label}:stop:${reason?.reason ?? ''}`)
    onEnd?.()
  })
  const ended = new Promise<{ type: string; code: number }>(() => {})
  return {
    close,
    stop,
    kernel: {
      stop,
      spawn: vi.fn(async () => ({
        cols: 80,
        rows: 24,
        output: new ReadableStream<Uint8Array>(),
        ended,
        write: async () => {},
        resize: () => {},
        close,
      })),
      stats: () => ({ cpus: 1 }),
      memoryMiB: 512,
    },
  }
}

const bootMsg = () => ({
  type: 'boot',
  kernelBytes: new Uint8Array([1]),
  distroBytes: new Uint8Array([2]),
  busyboxSuidApk: null,
  cols: 80,
  rows: 24,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('package vm worker', () => {
  it('stops the previous kernel and closes its pty on restart', async () => {
    const k1 = makeFakeKernel('k1')
    const k2 = makeFakeKernel('k2')
    const worker = await loadPackageWorker()
    h.kernels.push(k1.kernel, k2.kernel)

    worker.send({ type: 'sh:init', folderName: 'pages', readOnly: false })
    worker.send(bootMsg())
    await vi.waitFor(() => expect(worker.posted.filter((m) => m.type === 'boot:ready')).toHaveLength(1))

    // Second boot after shell exit must close k1 pty and stop k1 before booting k2.
    worker.send(bootMsg())
    await vi.waitFor(() => expect(worker.posted.filter((m) => m.type === 'boot:ready')).toHaveLength(2))

    expect(k1.close).toHaveBeenCalledTimes(1)
    expect(k1.stop).toHaveBeenCalledWith({ code: 0, reason: 'restart' })
    expect(k2.stop).not.toHaveBeenCalled()
    expect(h.events.slice(0, 2)).toEqual(['k1:pty-close', 'k1:stop:restart'])
  })

  it('stops programs before flushing workspace on shutdown and keeps folder readable', async () => {
    const k1 = makeFakeKernel('k1')
    const worker = await loadPackageWorker()
    h.kernels.push(k1.kernel)

    worker.send({ type: 'sh:init', folderName: 'pages', readOnly: false })
    const wrote = await worker.rpc({
      method: 'folder:write',
      path: '/note.md',
      data: new TextEncoder().encode('final words'),
    })
    expect(wrote.ok).toBe(true)
    expect(typeof wrote.result).toBe('string')
    const writeStamp = wrote.result as string

    worker.send(bootMsg())
    await vi.waitFor(() => expect(worker.posted.filter((m) => m.type === 'boot:ready')).toHaveLength(1))

    const shut = await worker.rpc({ method: 'shutdown' })
    expect(shut).toMatchObject({ ok: true, result: true })
    expect(h.events).toEqual(['k1:pty-close', 'k1:stop:close', 'flush', 'dispose'])

    const walk = await worker.rpc({ method: 'folder:walk' })
    expect(walk.ok).toBe(true)
    const entries = walk.result as Array<{ path: string; type: string; stamp: string; read?: string }>
    expect(entries).toEqual([expect.objectContaining({ path: '/note.md', type: 'file', stamp: writeStamp })])
    expect('read' in entries[0]!).toBe(false)

    // Reading via the guest 9p handle records `read` matching the written stamp.
    expect(h.pageFolder).not.toBeNull()
    const pageFolder = h.pageFolder as unknown as {
      open: (p: string, flags: { read: boolean; write: boolean; truncate: boolean; append: boolean }) => {
        read: (offset: number, length: number) => Uint8Array
        close?: () => void
      }
    }
    const fh = pageFolder.open('/note.md', { read: true, write: false, truncate: false, append: false })
    expect(new TextDecoder().decode(fh.read(0, 64))).toBe('final words')
    fh.close?.()

    const walkAfterRead = await worker.rpc({ method: 'folder:walk' })
    expect(walkAfterRead.ok).toBe(true)
    expect(walkAfterRead.result).toEqual([
      expect.objectContaining({ path: '/note.md', type: 'file', stamp: writeStamp, read: writeStamp }),
    ])

    const read = await worker.rpc({ method: 'folder:read', path: '/note.md' })
    expect(read.ok).toBe(true)
    expect(new TextDecoder().decode(read.result as Uint8Array)).toBe('final words')
  })
})
