import { MemoryFs } from 'unkernel/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCloudBlobKey, sha256Hex, type PersistedManifest } from '../src/manifest.ts'
import { OpfsStore, type ManifestReadResult, type WorkspaceBlobStore } from '../src/opfs-store.ts'
import { createWorkspaceEngine } from '../src/workspace-fs.ts'

class MockBlobStore implements WorkspaceBlobStore {
  manifestResult: ManifestReadResult = { kind: 'empty' }
  manifestWrites: Array<{ gen: number; manifest: PersistedManifest }> = []
  blobs = new Map<string, Uint8Array>()
  blobWrites = 0
  availableResult = true
  failReadManifest: Error | null = null
  failWriteBlob: Error | null = null
  failWriteManifest: Error | null = null
  #lock: Promise<unknown> = Promise.resolve()

  async available(): Promise<boolean> {
    return this.availableResult
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(fn, fn)
    this.#lock = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async readManifest(): Promise<ManifestReadResult> {
    if (this.failReadManifest) throw this.failReadManifest
    if (this.manifestResult.kind === 'ok') {
      return {
        kind: 'ok',
        gen: this.manifestResult.gen,
        manifest: structuredClone(this.manifestResult.manifest),
      }
    }
    return this.manifestResult
  }

  async writeManifest(manifest: PersistedManifest, gen: number): Promise<void> {
    if (this.failWriteManifest) throw this.failWriteManifest
    const copy = structuredClone(manifest)
    this.manifestWrites.push({ gen, manifest: copy })
    this.manifestResult = { kind: 'ok', gen, manifest: copy }
  }

  async readBlob(blobName: string): Promise<Uint8Array | null> {
    const d = this.blobs.get(blobName)
    return d ? new Uint8Array(d) : null
  }

  async writeBlob(blobName: string, data: Uint8Array): Promise<void> {
    if (this.failWriteBlob) throw this.failWriteBlob
    this.blobWrites++
    this.blobs.set(blobName, new Uint8Array(data))
  }

  async deleteBlob(blobName: string): Promise<void> {
    this.blobs.delete(blobName)
  }

  async listBlobs(): Promise<string[]> {
    return [...this.blobs.keys()]
  }

  watchCommits(): () => void {
    return () => {}
  }
}

class InMemoryFileHandle {
  bytes: Uint8Array
  createSyncAccessHandle?: () => Promise<unknown>
  constructor(initial = new Uint8Array()) {
    this.bytes = initial
  }
  async getFile() {
    const copy = this.bytes
    return { size: copy.byteLength, arrayBuffer: async () => copy.slice().buffer }
  }
  async createWritable() {
    let chunks: Uint8Array[] = []
    return {
      write: async (data: Uint8Array) => {
        chunks.push(new Uint8Array(data))
      },
      close: async () => {
        const total = chunks.reduce((n, c) => n + c.byteLength, 0)
        const out = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          out.set(c, off)
          off += c.byteLength
        }
        this.bytes = out
      },
    }
  }
}

class InMemoryDirHandle {
  dirs = new Map<string, InMemoryDirHandle>()
  files = new Map<string, InMemoryFileHandle>()

  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    let d = this.dirs.get(name)
    if (!d) {
      if (!opts?.create) throw new DOMException('missing dir', 'NotFoundError')
      d = new InMemoryDirHandle()
      this.dirs.set(name, d)
    }
    return d
  }

  async getFileHandle(name: string, opts?: { create?: boolean }) {
    let f = this.files.get(name)
    if (!f) {
      if (!opts?.create) throw new DOMException('missing file', 'NotFoundError')
      f = new InMemoryFileHandle()
      this.files.set(name, f)
    }
    return f
  }

  async *keys() {
    yield* this.files.keys()
    yield* this.dirs.keys()
  }

  async removeEntry(name: string) {
    if (!this.files.delete(name) && !this.dirs.delete(name)) {
      throw new DOMException('missing entry', 'NotFoundError')
    }
  }
}

const origNavigator = globalThis.navigator

afterEach(() => {
  Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true })
})

const useInMemoryOpfs = (storageRoot: InMemoryDirHandle): void => {
  let held: Promise<unknown> = Promise.resolve()
  const locks = {
    request: <T>(_name: string, fn: () => Promise<T>): Promise<T> => {
      const run = held.then(fn)
      held = run.catch(() => {})
      return run
    },
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage: { getDirectory: async () => storageRoot }, locks },
    configurable: true,
  })
}

describe('OpfsStore two-slot rotation and corruption handling', () => {
  it('survives truncated slot B by falling back to slot A, and detects total corruption without wiping', async () => {
    const storageRoot = new InMemoryDirHandle()
    useInMemoryOpfs(storageRoot)

    const opfs = new OpfsStore()
    expect(await opfs.readManifest()).toEqual({ kind: 'empty' })

    const m1: PersistedManifest = { v: 1, updatedAt: 100, entries: {} }
    const m2: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      entries: { '/kept': { type: 'dir', mode: 0o700, mtimeMs: 200, updatedAt: 200 } },
    }
    await opfs.writeManifest(m1, 1) // writes meta-a.json
    await opfs.writeManifest(m2, 2) // writes meta-b.json

    const ok2 = await opfs.readManifest()
    expect(ok2).toMatchObject({ kind: 'ok', gen: 2 })

    // Simulate crash during gen 2 write leaving truncated meta-b.json while meta-a.json (gen 1) is intact.
    const rootDir = storageRoot.dirs.get('sh-v1')!
    rootDir.files.get('meta-b.json')!.bytes = new TextEncoder().encode('{"v":1,"gen":2,"manifest":')
    const fallback = await opfs.readManifest()
    expect(fallback).toEqual({ kind: 'ok', gen: 1, manifest: m1 })

    // Corrupt remaining slot -> returns 'corrupt' instead of 'empty'.
    rootDir.files.get('meta-a.json')!.bytes = new TextEncoder().encode('truncated')
    expect(await opfs.readManifest()).toEqual({ kind: 'corrupt' })
  })

  it('brings an idle tab up to date when another tab saves, so its next write keeps that edit', async () => {
    useInMemoryOpfs(new InMemoryDirHandle())
    const memA = new MemoryFs()
    const tabA = createWorkspaceEngine(memA, new OpfsStore())
    await tabA.hydrate()
    memA.writeFile('/notes.txt', 'v1\n', { mode: 0o644 })
    await tabA.flush()
    const memB = new MemoryFs()
    const tabB = createWorkspaceEngine(memB, new OpfsStore())
    await tabB.hydrate()

    const settle = async (memFs: MemoryFs, text: string): Promise<void> => {
      for (let i = 0; i < 50 && memFs.readText('/notes.txt') !== text; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    memA.writeFile('/notes.txt', 'v1\nfrom A\n', { mode: 0o644 })
    await tabA.flush()
    await settle(memB, 'v1\nfrom A\n')
    expect(memB.readText('/notes.txt')).toBe('v1\nfrom A\n')

    memB.writeFile('/notes.txt', `${memB.readText('/notes.txt')}from B\n`, { mode: 0o644 })
    await tabB.flush()
    await settle(memA, 'v1\nfrom A\nfrom B\n')
    expect(memA.readText('/notes.txt')).toBe('v1\nfrom A\nfrom B\n')
    tabA.dispose()
    tabB.dispose()
  })

  it('answers another tab commit without a commit of its own when the tabs disagree on a blob', async () => {
    const storageRoot = new InMemoryDirHandle()
    useInMemoryOpfs(storageRoot)
    const memA = new MemoryFs()
    const tabA = createWorkspaceEngine(memA, new OpfsStore())
    await tabA.hydrate()
    memA.writeFile('/x.txt', 'xxxx', { mode: 0o644 })
    await tabA.flush()
    const blobs = storageRoot.dirs.get('sh-v1')!.dirs.get('blobs')!
    blobs.files.get(await sha256Hex(new TextEncoder().encode('xxxx')))!.bytes = new TextEncoder().encode('yyyy')
    const memB = new MemoryFs()
    const tabB = createWorkspaceEngine(memB, new OpfsStore())
    await tabB.hydrate()
    expect(memB.exists('/x.txt')).toBe(false)

    const commits = vi.spyOn(OpfsStore.prototype, 'writeManifest')
    memB.writeFile('/b.txt', 'b', { mode: 0o644 })
    await tabB.flush()
    for (let i = 0; i < 50 && !memA.exists('/b.txt'); i++) await new Promise((r) => setTimeout(r, 10))
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10))
    tabA.dispose()
    tabB.dispose()

    expect(memA.readText('/b.txt')).toBe('b')
    expect(commits).toHaveBeenCalledTimes(1)
  })

  it('keeps a committed blob when a copy of its file is persisted and the tab dies mid-write', async () => {
    const storageRoot = new InMemoryDirHandle()
    useInMemoryOpfs(storageRoot)
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, new OpfsStore())
    await engine.hydrate()
    memFs.writeFile('/a.txt', 'precious', { mode: 0o644 })
    await engine.flush()

    // The worker writes through a sync access handle: model the process dying right after its truncate(0).
    for (const file of storageRoot.dirs.get('sh-v1')!.dirs.get('blobs')!.files.values()) {
      file.createSyncAccessHandle = async () => ({
        truncate: () => {
          file.bytes = new Uint8Array()
        },
        write: () => {
          throw new Error('killed')
        },
        flush: () => {},
        close: () => {},
      })
    }
    memFs.writeFile('/b.txt', memFs.readFile('/a.txt'), { mode: 0o644 })
    await engine.flush()
    engine.dispose()

    const reloaded = new MemoryFs()
    const next = createWorkspaceEngine(reloaded, new OpfsStore())
    await next.hydrate()
    expect(reloaded.exists('/a.txt') && reloaded.readText('/a.txt')).toBe('precious')
    next.dispose()
  })
})

describe('createWorkspaceEngine invariants', () => {
  it('stays idempotent after hydrating non-empty dirs and symlinks with old timestamps (B1)', async () => {
    const store = new MockBlobStore()
    const fileBytes = new TextEncoder().encode('ssh-secret')
    const hash = await sha256Hex(fileBytes)
    await store.writeBlob(hash, fileBytes)
    const oldDirTs = 1_700_000_000_000
    const oldFileTs = 1_700_000_000_123
    const oldLinkTs = 1_700_000_000_456

    store.manifestResult = {
      kind: 'ok',
      gen: 3,
      manifest: {
        v: 1,
        updatedAt: oldLinkTs,
        entries: {
          '/.ssh': { type: 'dir', mode: 0o700, mtimeMs: oldDirTs, updatedAt: oldDirTs },
          '/.ssh/id_ed25519': {
            type: 'file',
            mode: 0o600,
            size: fileBytes.byteLength,
            mtimeMs: oldFileTs,
            updatedAt: oldFileTs,
            sha256: hash,
            blobKey: createCloudBlobKey(),
          },
          '/links': { type: 'dir', mode: 0o755, mtimeMs: oldDirTs, updatedAt: oldDirTs },
          '/links/current': {
            type: 'symlink',
            target: '../.ssh/id_ed25519',
            mode: 0o777,
            mtimeMs: oldLinkTs,
            updatedAt: oldLinkTs,
          },
        },
      },
    }

    const memFs = new MemoryFs()
    const blobWritesBeforeHydrate = store.blobWrites
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()
    expect(store.blobWrites).toBe(blobWritesBeforeHydrate)

    expect(memFs.stat('/.ssh')?.mtimeMs).toBe(oldDirTs)
    expect(memFs.stat('/.ssh')?.mode).toBe(0o700)
    expect(memFs.stat('/links')?.mtimeMs).toBe(oldDirTs)
    expect(memFs.stat('/links/current')?.mtimeMs).toBe(oldLinkTs)

    const writesBeforeFlush = store.manifestWrites.length
    const flushRes = await engine.flush()
    expect(store.manifestWrites.length).toBe(writesBeforeFlush)
    expect(flushRes.revision).toBe(0)
    expect(flushRes.manifest.entries['/.ssh']).toMatchObject({ updatedAt: oldDirTs })
    expect(flushRes.manifest.entries['/links/current']).toMatchObject({ updatedAt: oldLinkTs })

    engine.dispose()
  })

  it('disables OPFS without overwriting a corrupt manifest (B2)', async () => {
    const store = new MockBlobStore()
    store.manifestResult = { kind: 'corrupt' }
    await store.writeBlob('orphan-blob', new Uint8Array([1, 2, 3]))

    const memFs = new MemoryFs()
    const blobWritesBeforeHydrate = store.blobWrites
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()
    expect(store.blobWrites).toBe(blobWritesBeforeHydrate)

    expect(engine.isOpfsEnabled()).toBe(false)
    expect(store.manifestWrites.length).toBe(0)
    expect(store.blobs.has('orphan-blob')).toBe(true)

    memFs.writeFile('/in-memory.txt', 'still works', { mode: 0o644 })
    const flushRes = await engine.flush()
    expect(flushRes.manifest.entries['/in-memory.txt']).toBeDefined()
    expect(store.manifestWrites.length).toBe(0)

    engine.dispose()
  })

  it('continues in memory when OPFS throws QuotaExceededError or readManifest fails (I1)', async () => {
    const bootErrStore = new MockBlobStore()
    bootErrStore.failReadManifest = new DOMException('corrupt backend', 'UnknownError')
    const memFsBoot = new MemoryFs()
    const engineBoot = createWorkspaceEngine(memFsBoot, bootErrStore)
    await engineBoot.hydrate()
    expect(engineBoot.isOpfsEnabled()).toBe(false)
    expect(memFsBoot.exists('/hello.txt')).toBe(true)
    engineBoot.dispose()

    const runtimeErrStore = new MockBlobStore()
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, runtimeErrStore)
    await engine.hydrate()
    expect(engine.isOpfsEnabled()).toBe(true)

    runtimeErrStore.failWriteBlob = new DOMException('full', 'QuotaExceededError')
    memFs.writeFile('/big.txt', 'overflows quota', { mode: 0o644 })
    const flushRes = await engine.flush()
    expect(engine.isOpfsEnabled()).toBe(false)
    expect(flushRes.revision).toBeGreaterThan(0)
    expect(flushRes.manifest.entries['/big.txt']).toBeDefined()

    engine.dispose()
  })

  it('drops missing OPFS blobs during hydration instead of tombstoning them (I3)', async () => {
    const store = new MockBlobStore()
    const presentBytes = new TextEncoder().encode('present')
    const presentHash = await sha256Hex(presentBytes)
    await store.writeBlob(presentHash, presentBytes)
    const missingHash = '0'.repeat(64)

    store.manifestResult = {
      kind: 'ok',
      gen: 1,
      manifest: {
        v: 1,
        updatedAt: 500,
        entries: {
          '/present.txt': {
            type: 'file',
            mode: 0o644,
            size: presentBytes.byteLength,
            mtimeMs: 500,
            updatedAt: 500,
            sha256: presentHash,
            blobKey: createCloudBlobKey(),
          },
          '/missing-blob.txt': {
            type: 'file',
            mode: 0o644,
            size: 10,
            mtimeMs: 500,
            updatedAt: 500,
            sha256: missingHash,
            blobKey: createCloudBlobKey(),
          },
        },
      },
    }

    const memFs = new MemoryFs()
    const blobWritesBeforeHydrate = store.blobWrites
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()
    expect(store.blobWrites).toBe(blobWritesBeforeHydrate)

    expect(memFs.exists('/present.txt')).toBe(true)
    expect(memFs.exists('/missing-blob.txt')).toBe(false)
    const flushed = await engine.flush()
    expect(flushed.manifest.entries['/missing-blob.txt']).toBeUndefined()

    engine.dispose()
  })

  it('merges concurrent tabs via OPFS generation counters without losing edits (I2)', async () => {
    const sharedStore = new MockBlobStore()
    const memA = new MemoryFs()
    const memB = new MemoryFs()
    const engA = createWorkspaceEngine(memA, sharedStore)
    const engB = createWorkspaceEngine(memB, sharedStore)

    await engA.hydrate()
    await engB.hydrate()

    memA.writeFile('/from-a.txt', 'alpha', { mode: 0o644 })
    await engA.flush()

    await new Promise((r) => setTimeout(r, 5))
    memB.writeFile('/from-b.txt', 'beta', { mode: 0o644 })
    const flushB = await engB.flush()

    expect(flushB.manifest.entries['/from-a.txt']?.type).toBe('file')
    expect(flushB.manifest.entries['/from-b.txt']?.type).toBe('file')
    expect(memB.readText('/from-a.txt')).toBe('alpha')
    expect(memB.readText('/from-b.txt')).toBe('beta')

    // Idle Tab A flushing after Tab B wrote gen+1 should pull /from-b.txt without writing another gen back to OPFS.
    const writesBeforeIdleFlush = sharedStore.manifestWrites.length
    await engA.flush()
    expect(memA.readText('/from-b.txt')).toBe('beta')
    expect(sharedStore.manifestWrites.length).toBe(writesBeforeIdleFlush)

    // Cross-account replace in Tab A (ws-alice -> ws-bob) causes Tab B flush to replace without merging Alice files.
    await engA.applyRemote(
      {
        v: 1,
        updatedAt: Date.now() + 50,
        workspaceId: 'ws-alice',
        entries: {
          ...flushB.manifest.entries,
        },
      },
      [],
    )
    await engB.flush()
    const bobFile = new TextEncoder().encode('bob-only')
    const bobHash = await sha256Hex(bobFile)
    await engA.replaceRemote(
      {
        v: 1,
        updatedAt: Date.now() + 100,
        workspaceId: 'ws-bob',
        entries: {
          '/bob.txt': {
            type: 'file',
            mode: 0o644,
            size: bobFile.byteLength,
            mtimeMs: 100,
            updatedAt: 100,
            sha256: bobHash,
            blobKey: createCloudBlobKey(),
          },
        },
      },
      [{ path: '/bob.txt', data: bobFile }],
    )
    const writesBeforeTabBSwitchAdopt = sharedStore.manifestWrites.length
    await engB.flush()
    expect(memB.readText('/bob.txt')).toBe('bob-only')
    expect(memB.exists('/from-a.txt')).toBe(false)
    expect(sharedStore.manifestWrites.length).toBe(writesBeforeTabBSwitchAdopt)

    engA.dispose()
    engB.dispose()
  })

  it('detects file replacement by mv when size, mode, mtime, and version match (M5)', async () => {
    const store = new MockBlobStore()
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()

    memFs.writeFile('/target.txt', 'aaaa', { mode: 0o644 })
    memFs.setattr('/target.txt', { mtimeMs: 12345 })
    await engine.flush()

    memFs.writeFile('/source.txt', 'bbbb', { mode: 0o644 })
    memFs.setattr('/source.txt', { mtimeMs: 12345 })
    memFs.move('/source.txt', '/target.txt')
    const flushed = await engine.flush()

    expect(memFs.readText('/target.txt')).toBe('bbbb')
    expect(flushed.manifest.entries['/target.txt']).toMatchObject({
      sha256: await sha256Hex(new TextEncoder().encode('bbbb')),
    })

    // Preserves blobKey on chmod (no blob reupload), rotates opaque blobKey on content change.
    const keyBeforeChmod = (flushed.manifest.entries['/target.txt'] as { blobKey: string }).blobKey
    memFs.setattr('/target.txt', { mode: 0o600 })
    const afterChmod = await engine.flush()
    expect(afterChmod.manifest.entries['/target.txt']).toMatchObject({
      mode: 0o600,
      blobKey: keyBeforeChmod,
    })

    memFs.writeFile('/target.txt', 'cccc', { mode: 0o600 })
    const afterContent = await engine.flush()
    const keyAfterContent = (afterContent.manifest.entries['/target.txt'] as { blobKey: string }).blobKey
    expect(keyAfterContent).not.toBe(keyBeforeChmod)
    expect(keyAfterContent.startsWith('sh/blobs/')).toBe(true)

    engine.dispose()
  })

  it('exercises real applyRemote: descendant guard, symlink parent mkdir, orphan blob GC, and dir mtime stability (B1/M6/M7/I7)', async () => {
    const store = new MockBlobStore()
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()

    memFs.mkdirp('/keep-dir', { mode: 0o700 })
    const oldBytes = new TextEncoder().encode('old-file-body')
    const oldHash = await sha256Hex(oldBytes)
    memFs.writeFile('/replace-dir', oldBytes, { mode: 0o644 })
    await engine.flush()
    expect(store.blobs.has(oldHash)).toBe(true)

    const dirTs = 1_700_000_000_000
    const childTs = Date.now() + 200
    const remoteFileBytes = new TextEncoder().encode('remote-new')
    const remoteFileHash = await sha256Hex(remoteFileBytes)

    // Write local newer child inside /keep-dir while remote has older delete tombstone for /keep-dir.
    memFs.writeFile('/keep-dir/local-child.txt', 'stay', { mode: 0o644 })
    await engine.flush()

    const merged: PersistedManifest = {
      v: 1,
      updatedAt: childTs,
      entries: {
        '/keep-dir': { type: 'deleted', deletedAt: dirTs },
        '/replace-dir': { type: 'dir', mode: 0o755, mtimeMs: childTs, updatedAt: childTs },
        '/replace-dir/nested.txt': {
          type: 'file',
          mode: 0o600,
          size: remoteFileBytes.byteLength,
          mtimeMs: childTs,
          updatedAt: childTs,
          sha256: remoteFileHash,
          blobKey: createCloudBlobKey(),
        },
        '/deep/sym/link': {
          type: 'symlink',
          target: '../../replace-dir/nested.txt',
          mode: 0o777,
          mtimeMs: childTs,
          updatedAt: childTs,
        },
      },
    }

    await engine.applyRemote(merged, [{ path: '/replace-dir/nested.txt', data: remoteFileBytes }])

    // Descendant guard keeps /keep-dir/local-child.txt alive.
    expect(memFs.exists('/keep-dir/local-child.txt')).toBe(true)
    // File replaced by dir had its old OPFS blob GC'd (M6).
    expect(store.blobs.has(oldHash)).toBe(false)
    // Symlink parent /deep/sym was created automatically (M7).
    expect(memFs.stat('/deep/sym/link')?.type).toBe('symlink')
    // Parent dir /replace-dir retains remote mtimeMs even though child file was written inside it (B1).
    expect(memFs.stat('/replace-dir')?.mtimeMs).toBe(childTs)

    // Subsequent flush sees no phantom changes to /replace-dir or /deep/sym/link.
    const writesBefore = store.manifestWrites.length
    await engine.flush()
    // /deep/sym were created implicitly by mkdirp when writing /deep/sym/link, so first flush records those 2 parent dirs cleanly.
    expect(store.manifestWrites.length).toBeLessThanOrEqual(writesBefore + 1)
    const writesAfter = store.manifestWrites.length
    await engine.flush()
    expect(store.manifestWrites.length).toBe(writesAfter)

    engine.dispose()
  })

  it('collects the blob of a persist whose manifest never committed on the next commit', async () => {
    const storageRoot = new InMemoryDirHandle()
    useInMemoryOpfs(storageRoot)
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, new OpfsStore())
    await engine.hydrate()
    const root = storageRoot.dirs.get('sh-v1')!
    const getFileHandle = root.getFileHandle.bind(root)
    root.getFileHandle = async (name, opts) => {
      if (opts?.create) throw new DOMException('full', 'QuotaExceededError')
      return await getFileHandle(name, opts)
    }
    memFs.writeFile('/big.bin', 'never committed', { mode: 0o644 })
    await engine.flush()
    engine.dispose()
    const blobs = root.dirs.get('blobs')!.files
    const orphan = await sha256Hex(new TextEncoder().encode('never committed'))
    expect(blobs.has(orphan)).toBe(true)

    Reflect.deleteProperty(root, 'getFileHandle')
    const nextFs = new MemoryFs()
    const next = createWorkspaceEngine(nextFs, new OpfsStore())
    await next.hydrate()
    nextFs.writeFile('/note.txt', 'kept', { mode: 0o644 })
    await next.flush()
    next.dispose()
    expect(blobs.has(orphan)).toBe(false)
    expect(blobs.has(await sha256Hex(new TextEncoder().encode('kept')))).toBe(true)
  })

  it('skips a file the guest removes while an earlier file is hashed, and still saves the rest', async () => {
    const store = new MockBlobStore()
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()
    memFs.writeFile('/a.txt', 'aaaa', { mode: 0o644 })
    memFs.setattr('/a.txt', { mtimeMs: 12345 })
    await engine.flush()

    memFs.writeFile('/a.txt', 'bbbb', { mode: 0o644 })
    memFs.setattr('/a.txt', { mtimeMs: 12345 })
    memFs.writeFile('/tmp.lock', 'lock', { mode: 0o644 })
    const readFile = memFs.readFile.bind(memFs)
    memFs.readFile = (path) => {
      // A guest unlink over 9p lands while the persist awaits this file's hash.
      if (path === '/a.txt') queueMicrotask(() => memFs.rm('/tmp.lock'))
      return readFile(path)
    }
    const flushed = await engine.flush()
    engine.dispose()

    expect(flushed.manifest.entries['/a.txt']).toMatchObject({
      sha256: await sha256Hex(new TextEncoder().encode('bbbb')),
    })
    const reloaded = new MemoryFs()
    const next = createWorkspaceEngine(reloaded, store)
    await next.hydrate()
    expect(reloaded.readText('/a.txt')).toBe('bbbb')
    next.dispose()
  })

  it('records new content on the next persist after a persist fails midway', async () => {
    const store = new MockBlobStore()
    const memFs = new MemoryFs()
    const engine = createWorkspaceEngine(memFs, store)
    await engine.hydrate()
    memFs.writeFile('/a.txt', 'aaaa', { mode: 0o644 })
    memFs.setattr('/a.txt', { mtimeMs: 12345 })
    await engine.flush()

    // Same size, mode and mtime as the saved entry: only the content changed.
    memFs.writeFile('/a.txt', 'bbbb', { mode: 0o644 })
    memFs.setattr('/a.txt', { mtimeMs: 12345 })
    memFs.writeFile('/z.txt', 'zzzz', { mode: 0o644 })
    const readFile = memFs.readFile.bind(memFs)
    memFs.readFile = (path) => {
      if (path === '/z.txt') throw new Error('read failed')
      return readFile(path)
    }
    await expect(engine.flush()).rejects.toThrow('read failed')
    memFs.readFile = readFile

    const flushed = await engine.flush()
    expect(flushed.manifest.entries['/a.txt']).toMatchObject({
      sha256: await sha256Hex(new TextEncoder().encode('bbbb')),
    })
    engine.dispose()
  })
})
