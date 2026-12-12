import { MemoryFs } from 'unkernel/node'
import { afterEach, describe, expect, it, vi } from 'vitest'

// src/main.ts runs against a stub DOM, terminal and Worker: each test loads a fresh copy.
const h = vi.hoisted(() => {
  class FakeEl {
    hidden = false
    textContent = ''
    className = ''
    parent: FakeEl | null = null
    classes = new Set<string>()
    classList = {
      toggle: (name: string, on: boolean) => (on ? this.classes.add(name) : this.classes.delete(name)),
    }
    addEventListener(): void {}
    removeEventListener(): void {}
    append(...els: FakeEl[]): void {
      for (const el of els) el.parent = this
    }
    replaceChildren(): void {}
    remove(): void {}
    click(): void {}
    focus(): void {}
    contains(el: FakeEl | null): boolean {
      for (let node = el; node; node = node.parent) if (node === this) return true
      return false
    }
  }

  class FakeTerminal {
    cols = 80
    rows = 24
    bracketedPaste = false
    written: string[] = []
    #onData: Array<(data: string) => void> = []
    constructor() {
      h.terminals.push(this)
    }
    loadAddon(): void {}
    open(): void {}
    focus(): void {}
    reset(): void {}
    write(data: string | Uint8Array): void {
      this.written.push(typeof data === 'string' ? data : new TextDecoder().decode(data))
    }
    onData(fn: (data: string) => void): void {
      this.#onData.push(fn)
    }
    onResize(): void {}
    paste(text: string): void {
      this.type(this.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text)
    }
    type(data: string): void {
      for (const fn of this.#onData) fn(data)
    }
  }

  type Listener = (ev: { data?: unknown; message?: string }) => void
  class FakeWorker {
    posted: Array<Record<string, unknown>> = []
    #listeners: Record<string, Listener[]> = {}
    constructor() {
      h.workers.push(this)
    }
    addEventListener(type: string, fn: Listener): void {
      ;(this.#listeners[type] ??= []).push(fn)
    }
    postMessage(msg: Record<string, unknown>): void {
      this.posted.push(msg)
      if (msg.type === 'rpc') queueMicrotask(() => h.answerRpc(this, msg))
    }
    terminate(): void {}
    emit(msg: Record<string, unknown>): void {
      for (const fn of this.#listeners.message ?? []) fn({ data: msg })
    }
    fail(message: string): void {
      for (const fn of this.#listeners.error ?? []) fn({ message })
    }
  }

  return {
    FakeEl,
    FakeTerminal,
    FakeWorker,
    terminals: [] as FakeTerminal[],
    workers: [] as FakeWorker[],
    answerRpc: (_worker: FakeWorker, _msg: Record<string, unknown>): void => {},
  }
})

vi.mock('ghostty-web', () => ({
  init: async () => {},
  FitAddon: class {
    fit(): void {}
    observeResize(): void {}
  },
  Terminal: h.FakeTerminal,
}))
vi.mock('@fkn/lib', () => ({ relayWorker: async () => {} }))
vi.mock('@fkn/lib/api', () => ({ apiWithin: async () => {} }))
vi.mock('../src/cloud-fkn.ts', () => ({ createFknCloudPort: () => ({}) }))
vi.mock('../src/cloud-sync.ts', () => ({
  createCloudSyncController: () => ({
    getState: () => ({ authState: 'unknown', accountName: null }),
    onStateChange: () => () => {},
    start: async () => {},
    syncNow: async () => {},
    notifyLocalPersisted: () => {},
  }),
}))

type FakeWorker = InstanceType<typeof h.FakeWorker>

interface FakeFileEntry {
  name: string
  isFile: true
  isDirectory: false
  file: (ok: (file: File) => void, fail: (err: Error) => void) => void
}
interface FakeDirEntry {
  name: string
  isFile: false
  isDirectory: true
  createReader: () => { readEntries: (ok: (batch: FakeEntry[]) => void, fail: (err: Error) => void) => void }
}
type FakeEntry = FakeFileEntry | FakeDirEntry

const fileEntry = (name: string, content = name): FakeFileEntry => ({
  name,
  isFile: true,
  isDirectory: false,
  file: (ok) => ok(new File([content], name)),
})

const unreadable = (name: string): Error => new DOMException(`${name} could not be read`, 'NotReadableError')

const dirEntry = (name: string, children: FakeEntry[] | 'unreadable'): FakeDirEntry => ({
  name,
  isFile: false,
  isDirectory: true,
  createReader: () => {
    let batch = children
    return {
      readEntries: (ok, fail) => {
        if (batch === 'unreadable') return fail(unreadable(name))
        const out = batch
        batch = []
        ok(out)
      },
    }
  },
})

async function loadMain() {
  vi.resetModules()
  h.terminals.length = 0
  h.workers.length = 0
  const els = new Map<string, InstanceType<typeof h.FakeEl>>()
  const el = (id: string) => {
    let found = els.get(id)
    if (!found) {
      found = new h.FakeEl()
      els.set(id, found)
    }
    return found
  }
  el('terminal').parent = el('terminal-wrap')
  const windowListeners: Record<string, Array<(ev: unknown) => void>> = {}
  vi.stubGlobal('Node', h.FakeEl)
  vi.stubGlobal('Worker', h.FakeWorker)
  vi.stubGlobal('document', {
    getElementById: el,
    createElement: () => new h.FakeEl(),
    body: new h.FakeEl(),
    visibilityState: 'visible',
    addEventListener: () => {},
  })
  const win = {
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      ;(windowListeners[type] ??= []).push(fn)
    },
    removeEventListener: () => {},
  } as unknown as Window
  vi.stubGlobal('window', win)

  await import('../src/main.ts')
  const term = h.terminals[0]!
  const worker = (): FakeWorker => h.workers.at(-1)!
  const waitForBoot = (w: FakeWorker) =>
    vi.waitFor(() => expect(w.posted.some((msg) => msg.type === 'boot')).toBe(true))
  await waitForBoot(worker())

  return {
    spike: win.__shSpike,
    term,
    toast: el('toast'),
    terminalEl: el('terminal'),
    worker,
    waitForBoot,
    ready: (w = worker()) =>
      w.emit({
        type: 'boot:ready',
        timings: { compileMs: null, kernelReadyMs: 1, spawnedMs: 1, firstOutputMs: null, memoryMiB: 512, cpus: 1, jit: true },
        support: { ok: true, problems: [] },
      }),
    dispatch: (type: string, ev: Record<string, unknown>) => {
      for (const fn of windowListeners[type] ?? []) fn({ preventDefault: () => {}, ...ev })
    },
    dropEntries: (entries: FakeEntry[]) => {
      for (const fn of windowListeners.drop ?? []) {
        fn({
          preventDefault: () => {},
          dataTransfer: {
            types: ['Files'],
            items: entries.map((entry) => ({ webkitGetAsEntry: () => entry })),
            files: [],
          },
        })
      }
    },
  }
}

/** Answers fs:mkdir and fs:write like the worker does, on a real MemoryFs. */
function serveWorkspace(fs: MemoryFs): Array<string> {
  const calls: string[] = []
  h.answerRpc = (worker, msg) => {
    calls.push(`${String(msg.method)} ${String(msg.path)}`)
    try {
      if (msg.method === 'fs:mkdir') fs.mkdirp(msg.path as string)
      else if (msg.method === 'fs:write') fs.writeFile(msg.path as string, msg.data as Uint8Array)
      worker.emit({ type: 'rpc:result', id: msg.id, ok: true, result: true })
    } catch (err) {
      worker.emit({ type: 'rpc:result', id: msg.id, ok: false, error: (err as Error).message })
    }
  }
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('drag and drop upload', () => {
  it('overwrites a same-type file, skips a file/dir name clash and uploads the rest', async () => {
    const fs = new MemoryFs()
    fs.writeFile('/notes.txt', 'edited in the vm')
    fs.writeFile('/build', 'a file')
    fs.mkdirp('/data')
    const calls = serveWorkspace(fs)
    const app = await loadMain()
    app.ready()

    app.dropEntries([
      fileEntry('a.txt'),
      dirEntry('build', [fileEntry('x.txt')]),
      fileEntry('data'),
      fileEntry('notes.txt', 'from the desktop'),
      fileEntry('z.txt'),
    ])

    await vi.waitFor(() => expect(app.toast.textContent).toMatch(/^Uploaded /))
    expect(app.toast.textContent).toBe('Uploaded 3 file(s), skipped build, data')
    expect(app.toast.classes.has('is-error')).toBe(true)
    expect(fs.readText('/notes.txt')).toBe('from the desktop')
    expect(fs.readText('/a.txt')).toBe('a.txt')
    expect(fs.readText('/z.txt')).toBe('z.txt')
    expect(fs.readText('/build')).toBe('a file')
    expect(calls).not.toContain('fs:write /build/x.txt')
  })

  it('skips an entry it cannot read and uploads the rest of the drop', async () => {
    const fs = new MemoryFs()
    serveWorkspace(fs)
    const app = await loadMain()
    app.ready()

    const gone: FakeFileEntry = { ...fileEntry('gone.txt'), file: (_ok, fail) => fail(unreadable('gone.txt')) }
    app.dropEntries([fileEntry('good.txt'), dirEntry('locked', 'unreadable'), dirEntry('proj', [fileEntry('a.txt'), gone])])

    await vi.waitFor(() => expect(app.toast.textContent).toMatch(/^Uploaded /))
    expect(app.toast.textContent).toBe('Uploaded 2 file(s), skipped locked, proj/gone.txt')
    expect(fs.readText('/good.txt')).toBe('good.txt')
    expect(fs.readText('/proj/a.txt')).toBe('a.txt')
    expect(fs.exists('/locked')).toBe(false)
  })

  it('stops a drop when the shell restarts mid-upload instead of writing into the new VM', async () => {
    const fs = new MemoryFs()
    const calls = serveWorkspace(fs)
    const app = await loadMain()
    app.ready()
    const answer = h.answerRpc
    h.answerRpc = (worker, msg) => {
      answer(worker, msg)
      if (msg.method === 'fs:write' && msg.path === '/a.txt') {
        worker.emit({ type: 'pty:exit', summary: 'exit 0' })
        app.term.type('\r')
      }
    }

    app.dropEntries([fileEntry('a.txt'), fileEntry('b.txt'), fileEntry('c.txt')])

    await vi.waitFor(() => expect(app.toast.textContent).toMatch(/^Upload stopped/))
    expect(app.toast.textContent).toBe('Upload stopped after 1 file(s): the shell restarted')
    expect(calls.filter((call) => call.startsWith('fs:write'))).toEqual(['fs:write /a.txt'])
  })

  it('reports a drop whose every entry is unreadable without waiting for the VM', async () => {
    const calls = serveWorkspace(new MemoryFs())
    const app = await loadMain()

    app.dropEntries([dirEntry('locked', 'unreadable')])

    await vi.waitFor(() => expect(app.toast.textContent).toBe('Uploaded 0 file(s), skipped locked'))
    expect(app.toast.classes.has('is-error')).toBe(true)
    expect(calls).toEqual([])
  })

  it('refuses a drop over 128 MiB in total without reading any file', async () => {
    const calls = serveWorkspace(new MemoryFs())
    const app = await loadMain()
    app.ready()

    const read = vi.fn(async () => new ArrayBuffer(8))
    const big = (name: string): FakeFileEntry => ({
      ...fileEntry(name),
      file: (ok) => ok({ name, size: 70 * 1024 * 1024, arrayBuffer: read } as unknown as File),
    })
    app.dropEntries([fileEntry('small.txt'), big('a.iso'), big('b.iso')])

    await vi.waitFor(() => expect(app.toast.textContent).toBe('Upload failed: drop is over 128 MiB'))
    expect(app.toast.classes.has('is-error')).toBe(true)
    expect(read).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

describe('text drop', () => {
  it('pastes dropped text, so a program with bracketed paste on gets it bracketed', async () => {
    const app = await loadMain()
    app.ready()
    app.term.bracketedPaste = true

    app.dispatch('drop', {
      target: app.terminalEl,
      dataTransfer: { types: ['text/plain'], getData: () => 'echo one\nrm -rf ~/files/tmp\n' },
    })

    expect(app.worker().posted.at(-1)).toEqual({
      type: 'pty:input',
      data: '\x1b[200~echo one\nrm -rf ~/files/tmp\n\x1b[201~',
    })
  })
})

describe('download', () => {
  it('keeps only the head of the last download for the test hook', async () => {
    const app = await loadMain()
    app.ready()
    const payload = new Uint8Array(1024 * 1024).map((_, i) => i % 251)

    app.worker().emit({ type: 'host:download', reqId: 7, filename: 'big.bin', data: payload, mimeType: 'application/gzip' })

    expect(app.worker().posted.at(-1)).toEqual({ type: 'host:response', reqId: 7, ok: true, result: null })
    const record = app.spike.getLastDownload()!
    expect(record).toMatchObject({ filename: 'big.bin', size: payload.byteLength, mimeType: 'application/gzip' })
    expect(record.head).toEqual(payload.slice(0, 64))
    const kept = Object.values(record).filter((value) => value instanceof Uint8Array)
    expect(kept.map((bytes) => bytes.byteLength)).toEqual([64])
  })
})

describe('session restart', () => {
  it('restarts on Enter after a boot failure, but not after an error in a booted worker', async () => {
    const app = await loadMain()
    const first = app.worker()
    app.spike.waitForReady().catch(() => {})
    first.emit({ type: 'boot:error', message: 'distro: HTTP 503' })
    expect(app.term.written.join('')).toContain('[sh] error: distro: HTTP 503; press Enter to restart')

    app.term.type('\r')
    expect(first.posted.some((msg) => msg.type === 'pty:input')).toBe(false)
    expect(h.workers).toHaveLength(2)
    const second = app.worker()
    await app.waitForBoot(second)

    app.spike.waitForReady().catch(() => {})
    second.fail('Worker failed to load')
    app.term.type('\r')
    expect(h.workers).toHaveLength(3)
    const third = app.worker()
    await app.waitForBoot(third)

    app.ready(third)
    third.fail('uncaught in a running worker')
    app.term.type('\r')
    expect(third.posted.at(-1)).toEqual({ type: 'pty:input', data: '\r' })
    expect(h.workers).toHaveLength(3)
  })
})
