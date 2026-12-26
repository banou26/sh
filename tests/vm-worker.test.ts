import { afterEach, describe, expect, it, vi } from 'vitest'

// src/vm.worker.ts runs with a stub `self` and a fake kernel: each test loads a fresh copy.
const h = vi.hoisted(() => ({
  kernel: null as unknown,
}))

vi.mock('unkernel/web', async () => {
  const { MemoryFs } = await vi.importActual<typeof import('unkernel/node')>('unkernel/node')
  return {
    MemoryFs,
    checkSupport: async () => ({ ok: true, problems: [] }),
    createKernel: async () => h.kernel,
  }
})
vi.mock('../src/guest-init.ts', () => ({
  GUEST_MACHINE: { memoryMiB: 512, zram: true },
  fetchGuestBootstrapAssets: async () => null,
  initGuestEnvironment: async () => {},
}))
vi.mock('../src/net-fkn.ts', () => ({
  createFknNetStack: () => ({ close: () => {} }),
  warmFknDataPlane: async () => {},
}))
vi.mock('../src/opfs-store.ts', () => ({ OpfsStore: class {} }))
vi.mock('../src/workspace-fs.ts', () => ({
  createWorkspaceEngine: () => ({ hydrate: async () => {}, schedulePersist: () => {} }),
}))

async function loadWorker() {
  vi.resetModules()
  const posted: Array<Record<string, unknown>> = []
  let onMessage: (ev: { data: unknown }) => void = () => {}
  vi.stubGlobal('self', {
    postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    addEventListener: (_type: string, fn: typeof onMessage) => {
      onMessage = fn
    },
  })
  await import('../src/vm.worker.ts')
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

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('vm worker', () => {
  it('refuses to create a workspace name over 255 bytes', async () => {
    const worker = await loadWorker()
    const long = `${'报'.repeat(90)}.pdf`
    const data = new Uint8Array([1])

    const write = await worker.rpc({ method: 'fs:write', path: `/${long}`, data })
    expect(write).toMatchObject({ ok: false, error: expect.stringContaining('ENAMETOOLONG') })
    const nested = await worker.rpc({ method: 'fs:write', path: `/docs/${'z'.repeat(256)}/a.txt`, data })
    expect(nested).toMatchObject({ ok: false, error: expect.stringContaining('ENAMETOOLONG') })
    const mkdir = await worker.rpc({ method: 'fs:mkdir', path: `/${'d'.repeat(256)}` })
    expect(mkdir).toMatchObject({ ok: false, error: expect.stringContaining('ENAMETOOLONG') })

    const fits = await worker.rpc({ method: 'fs:write', path: `/${'f'.repeat(255)}`, data })
    expect(fits).toMatchObject({ ok: true })
    const list = await worker.rpc({ method: 'fs:list', path: '/' })
    expect((list.result as Array<{ name: string }>).map((e) => e.name)).toEqual(['f'.repeat(255)])
  })

  it('applies the last resize and the keystrokes sent while the shell spawns', async () => {
    let releaseSpawn!: () => void
    const spawned = new Promise<void>((resolve) => {
      releaseSpawn = resolve
    })
    const pty = {
      cols: 0,
      rows: 0,
      writes: [] as Array<string | Uint8Array>,
      output: new ReadableStream<Uint8Array>(),
      ended: new Promise(() => {}),
      write: async (data: string | Uint8Array) => {
        pty.writes.push(data)
      },
      resize: (cols: number, rows: number) => {
        pty.cols = cols
        pty.rows = rows
      },
    }
    const spawn = vi.fn(async (_cmd: unknown, _args: unknown, size: { cols: number; rows: number }) => {
      pty.resize(size.cols, size.rows)
      await spawned
      return pty
    })
    h.kernel = { spawn, stats: () => ({ cpus: 1 }), memoryMiB: 512 }
    const worker = await loadWorker()

    worker.send({ type: 'pty:input', data: 'early ' })
    worker.send({ type: 'boot', cols: 80, rows: 24 })
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
    worker.send({ type: 'pty:resize', cols: 160, rows: 48 })
    worker.send({ type: 'pty:input', data: 'ls\r' })
    releaseSpawn()

    await vi.waitFor(() => expect(worker.posted.some((m) => m.type === 'boot:ready')).toBe(true))
    expect([pty.cols, pty.rows]).toEqual([160, 48])
    await vi.waitFor(() => expect(pty.writes).toEqual(['early ', 'ls\r']))
  })

  it('closes the previous pty and stops the previous kernel on restart', async () => {
    const makeKernel = (stop: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>) => ({
      spawn: vi.fn(async () => ({
        cols: 80,
        rows: 24,
        output: new ReadableStream<Uint8Array>(),
        ended: new Promise(() => {}),
        write: async () => {},
        resize: () => {},
        close,
      })),
      stop,
      stats: () => ({ cpus: 1 }),
      memoryMiB: 512,
    })
    const stop1 = vi.fn(async () => {})
    const close1 = vi.fn()
    const stop2 = vi.fn(async () => {})
    const close2 = vi.fn()
    h.kernel = makeKernel(stop1, close1)
    const worker = await loadWorker()

    worker.send({ type: 'boot', cols: 80, rows: 24 })
    await vi.waitFor(() => expect(worker.posted.filter((m) => m.type === 'boot:ready')).toHaveLength(1))

    h.kernel = makeKernel(stop2, close2)
    worker.send({ type: 'boot', cols: 80, rows: 24 })
    await vi.waitFor(() => expect(worker.posted.filter((m) => m.type === 'boot:ready')).toHaveLength(2))

    expect(close1).toHaveBeenCalledTimes(1)
    expect(stop1).toHaveBeenCalledWith({ code: 0, reason: 'restart' })
    expect(stop2).not.toHaveBeenCalled()
  })
})
