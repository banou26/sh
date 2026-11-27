import './node-shims.ts'
import { checkSupport, createKernel, MemoryFs, type KernelInstance, type Pty } from 'unkernel/web'

import {
  cloneManifest,
  cloudBlobKeyForPath,
  DEFAULT_SEED_TIMESTAMP,
  entriesEqual,
  entryTimestamp,
  normalizePath,
  opfsBlobName,
  parentPath,
  pathDepth,
  sha256Hex,
  type PersistedEntry,
  type PersistedManifest,
} from './manifest.ts'
import { createFknNetBackend, warmFknDataPlane } from './net-fkn.ts'
import { OpfsStore } from './opfs-store.ts'
import type {
  BootTimings,
  FlushResult,
  FsEntryInfo,
  MainToWorker,
  RemoteFilePayload,
  WorkerToMain,
} from './protocol.ts'

const post = (msg: WorkerToMain, transfer: Transferable[] = []): void => {
  self.postMessage(msg, transfer)
}

const PERSIST_DEBOUNCE_MS = 150
const DEFAULT_SEED_FILE = '/hello.txt'
const DEFAULT_SEED_TEXT = 'hello from sh.fkn.app 9p mount\n'

const memFs = new MemoryFs()
const opfs = new OpfsStore()

let opfsEnabled = false
let currentManifest: PersistedManifest = { v: 1, updatedAt: 0, entries: {} }
const memFsVersionByPath = new Map<string, number>()
let manifestRevision = 0
let suppressChangeDepth = 0
let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistChain: Promise<void> = Promise.resolve()

type LiveNode =
  | { type: 'file'; mode: number; size: number; mtimeMs: number; version: number }
  | { type: 'dir'; mode: number; mtimeMs: number }
  | { type: 'symlink'; mode: number; mtimeMs: number; target: string }

const collectLiveTree = (): Map<string, LiveNode> => {
  const tree = new Map<string, LiveNode>()
  const walk = (dirPath: string): void => {
    for (const entry of memFs.readdir(dirPath)) {
      const full = dirPath === '/' ? `/${entry.name}` : `${dirPath}/${entry.name}`
      const st = memFs.stat(full)
      if (!st) continue
      const mtimeMs = Math.round(st.mtimeMs ?? Date.now())
      if (st.type === 'dir') {
        tree.set(full, { type: 'dir', mode: st.mode ?? 0o755, mtimeMs })
        walk(full)
      } else if (st.type === 'symlink') {
        tree.set(full, {
          type: 'symlink',
          mode: st.mode ?? 0o777,
          mtimeMs,
          target: memFs.readlink(full),
        })
      } else {
        tree.set(full, {
          type: 'file',
          mode: st.mode ?? 0o644,
          size: st.size ?? 0,
          mtimeMs,
          version: st.version ?? 0,
        })
      }
    }
  }
  walk('/')
  return tree
}

const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = persistChain.then(fn, fn)
  persistChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

const persistNowLocked = async (): Promise<boolean> => {
  const now = Date.now()
  const live = collectLiveTree()
  const nextEntries: Record<string, PersistedEntry> = {}
  let changed = false

  for (const [path, node] of live) {
    const prev = currentManifest.entries[path]
    if (node.type === 'file') {
      if (
        prev?.type === 'file' &&
        memFsVersionByPath.get(path) === node.version &&
        prev.mode === node.mode &&
        prev.size === node.size &&
        prev.mtimeMs === node.mtimeMs
      ) {
        nextEntries[path] = prev
        continue
      }

      const bytes = memFs.readFile(path)
      const hash = await sha256Hex(bytes)
      const pathHash = await opfsBlobName(path)
      const blobKey = cloudBlobKeyForPath(path, pathHash)
      if (prev?.type === 'file' && prev.sha256 === hash) {
        const sameMeta =
          prev.mode === node.mode && prev.size === node.size && prev.mtimeMs === node.mtimeMs
        nextEntries[path] = sameMeta
          ? prev
          : {
              type: 'file',
              mode: node.mode,
              size: node.size,
              mtimeMs: node.mtimeMs,
              updatedAt: now,
              sha256: hash,
              blobKey: prev.blobKey,
            }
        if (!sameMeta) changed = true
      } else {
        if (opfsEnabled) {
          await opfs.writeBlob(pathHash, bytes)
        }
        nextEntries[path] = {
          type: 'file',
          mode: node.mode,
          size: node.size,
          mtimeMs: node.mtimeMs,
          updatedAt: now,
          sha256: hash,
          blobKey,
        }
        changed = true
      }
      memFsVersionByPath.set(path, node.version)
    } else if (node.type === 'dir') {
      if (prev?.type === 'dir' && prev.mode === node.mode && prev.mtimeMs === node.mtimeMs) {
        nextEntries[path] = prev
      } else {
        nextEntries[path] = {
          type: 'dir',
          mode: node.mode,
          mtimeMs: node.mtimeMs,
          updatedAt: now,
        }
        changed = true
      }
    } else {
      if (
        prev?.type === 'symlink' &&
        prev.target === node.target &&
        prev.mode === node.mode &&
        prev.mtimeMs === node.mtimeMs
      ) {
        nextEntries[path] = prev
      } else {
        nextEntries[path] = {
          type: 'symlink',
          target: node.target,
          mode: node.mode,
          mtimeMs: node.mtimeMs,
          updatedAt: now,
        }
        changed = true
      }
    }
  }

  for (const [path, prev] of Object.entries(currentManifest.entries)) {
    if (live.has(path)) continue
    memFsVersionByPath.delete(path)
    if (prev.type === 'deleted') {
      nextEntries[path] = prev
      continue
    }
    if (prev.type === 'file' && opfsEnabled) {
      await opfs.deleteBlob(await opfsBlobName(path))
    }
    nextEntries[path] = { type: 'deleted', deletedAt: now }
    changed = true
  }

  if (!changed) return false

  currentManifest = {
    v: 1,
    updatedAt: now,
    entries: nextEntries,
  }
  if (opfsEnabled) {
    await opfs.writeManifest(currentManifest)
  }
  manifestRevision++
  post({ type: 'fs:persisted', revision: manifestRevision })
  return true
}

const schedulePersist = (): void => {
  if (persistTimer !== null) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    void runSerialized(() => persistNowLocked()).catch((err: unknown) => {
      post({ type: 'log', message: `persist failed: ${err instanceof Error ? err.message : String(err)}` })
    })
  }, PERSIST_DEBOUNCE_MS)
}

const flushPersist = (): Promise<FlushResult> => {
  if (persistTimer !== null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  return runSerialized(async () => {
    await persistNowLocked()
    return { manifest: cloneManifest(currentManifest), revision: manifestRevision }
  })
}

const resetMemFs = (): void => {
  for (const name of memFs.list('/')) {
    memFs.rm(`/${name}`, { recursive: true, force: true })
  }
}

const hydrateFromOpfs = async (): Promise<void> => {
  opfsEnabled = await opfs.available()
  const loaded = opfsEnabled ? await opfs.readManifest() : null

  suppressChangeDepth++
  try {
    resetMemFs()
    memFsVersionByPath.clear()
    if (!loaded) {
      const seedBytes = new TextEncoder().encode(DEFAULT_SEED_TEXT)
      const hash = await sha256Hex(seedBytes)
      const pathHash = await opfsBlobName(DEFAULT_SEED_FILE)
      memFs.writeFile(DEFAULT_SEED_FILE, seedBytes, { mode: 0o644 })
      memFs.setattr(DEFAULT_SEED_FILE, { mode: 0o644, mtimeMs: DEFAULT_SEED_TIMESTAMP })
      const seedSt = memFs.stat(DEFAULT_SEED_FILE)
      if (seedSt?.version !== undefined) memFsVersionByPath.set(DEFAULT_SEED_FILE, seedSt.version)

      currentManifest = {
        v: 1,
        updatedAt: DEFAULT_SEED_TIMESTAMP,
        entries: {
          [DEFAULT_SEED_FILE]: {
            type: 'file',
            mode: 0o644,
            size: seedBytes.byteLength,
            mtimeMs: DEFAULT_SEED_TIMESTAMP,
            updatedAt: DEFAULT_SEED_TIMESTAMP,
            sha256: hash,
            blobKey: cloudBlobKeyForPath(DEFAULT_SEED_FILE, pathHash),
          },
        },
      }
      if (opfsEnabled) {
        await opfs.writeBlob(pathHash, seedBytes)
        await opfs.writeManifest(currentManifest)
      }
      return
    }

    currentManifest = cloneManifest(loaded)
    const dirs = Object.entries(loaded.entries)
      .filter(([, e]) => e.type === 'dir')
      .sort(([a], [b]) => pathDepth(a) - pathDepth(b) || a.localeCompare(b))
    for (const [path, e] of dirs) {
      if (e.type !== 'dir') continue
      memFs.mkdirp(path, { mode: e.mode })
      memFs.setattr(path, { mode: e.mode, mtimeMs: e.mtimeMs })
    }

    for (const [path, e] of Object.entries(loaded.entries)) {
      if (e.type !== 'file') continue
      const bytes = opfsEnabled ? await opfs.readBlob(await opfsBlobName(path)) : null
      if (!bytes) {
        post({ type: 'log', message: `missing OPFS blob during hydration: ${path}` })
        continue
      }
      memFs.writeFile(path, bytes, { mode: e.mode })
      memFs.setattr(path, { mode: e.mode, mtimeMs: e.mtimeMs })
      const st = memFs.stat(path)
      if (st?.version !== undefined) memFsVersionByPath.set(path, st.version)
    }

    for (const [path, e] of Object.entries(loaded.entries)) {
      if (e.type !== 'symlink') continue
      memFs.writeLink(path, e.target)
    }
  } finally {
    suppressChangeDepth--
  }
}

const applyRemoteManifest = async (
  merged: PersistedManifest,
  files: RemoteFilePayload[],
): Promise<boolean> => {
  return runSerialized(async () => {
    await persistNowLocked()
    const fileBytesByPath = new Map<string, Uint8Array>()
    for (const item of files) {
      fileBytesByPath.set(normalizePath(item.path), item.data)
    }

    const nextEntries: Record<string, PersistedEntry> = { ...currentManifest.entries }
    const deletedPaths: string[] = []
    const dirEntries: Array<[string, Extract<PersistedEntry, { type: 'dir' }>]> = []
    const fileEntries: Array<[string, Extract<PersistedEntry, { type: 'file' }>]> = []
    const symlinkEntries: Array<[string, Extract<PersistedEntry, { type: 'symlink' }>]> = []

    for (const [path, win] of Object.entries(merged.entries)) {
      const cur = currentManifest.entries[path]
      if (entriesEqual(win, cur)) continue
      if (cur && entryTimestamp(cur) > entryTimestamp(win)) continue

      if (win.type === 'deleted') {
        if (cur?.type === 'dir') {
          const winTs = entryTimestamp(win)
          const prefix = `${path}/`
          const hasNewerChild = Object.entries(currentManifest.entries).some(
            ([childPath, childEntry]) =>
              childPath.startsWith(prefix) &&
              childEntry.type !== 'deleted' &&
              entryTimestamp(childEntry) > winTs,
          )
          if (hasNewerChild) continue
        }
        deletedPaths.push(path)
        nextEntries[path] = { ...win }
      } else if (win.type === 'dir') {
        dirEntries.push([path, win])
      } else if (win.type === 'file') {
        fileEntries.push([path, win])
      } else {
        symlinkEntries.push([path, win])
      }
    }

    // Prune expired tombstones only when both local and merged agree the path is absent.
    for (const path of Object.keys(nextEntries)) {
      if (!(path in merged.entries) && nextEntries[path].type === 'deleted') {
        delete nextEntries[path]
      }
    }

    suppressChangeDepth++
    try {
      deletedPaths.sort((a, b) => pathDepth(b) - pathDepth(a))
      for (const path of deletedPaths) {
        const cur = currentManifest.entries[path]
        if (cur?.type === 'file' && opfsEnabled) {
          await opfs.deleteBlob(await opfsBlobName(path))
        }
        memFsVersionByPath.delete(path)
        memFs.rm(path, { recursive: true, force: true })
      }

      dirEntries.sort(([a], [b]) => pathDepth(a) - pathDepth(b) || a.localeCompare(b))
      for (const [path, d] of dirEntries) {
        const st = memFs.stat(path)
        if (st && st.type !== 'dir') {
          memFsVersionByPath.delete(path)
          memFs.rm(path, { recursive: true, force: true })
        }
        memFs.mkdirp(path, { mode: d.mode })
        memFs.setattr(path, { mode: d.mode, mtimeMs: d.mtimeMs })
        nextEntries[path] = { ...d }
      }

      for (const [path, f] of fileEntries) {
        const existingBytes = fileBytesByPath.get(path)
        const cur = currentManifest.entries[path]
        let bytes = existingBytes ?? null
        if (!bytes && cur?.type === 'file' && cur.sha256 === f.sha256) {
          bytes = memFs.exists(path) ? memFs.readFile(path) : null
        }
        if (!bytes) continue

        const st = memFs.stat(path)
        if (st && st.type === 'dir') {
          memFs.rm(path, { recursive: true, force: true })
        } else if (st && st.type === 'symlink') {
          memFs.rm(path, { force: true })
        }
        const parent = parentPath(path)
        if (parent !== '/') memFs.mkdirp(parent)
        memFs.writeFile(path, bytes, { mode: f.mode })
        memFs.setattr(path, { mode: f.mode, mtimeMs: f.mtimeMs })
        const updatedSt = memFs.stat(path)
        if (updatedSt?.version !== undefined) memFsVersionByPath.set(path, updatedSt.version)
        if (opfsEnabled) {
          await opfs.writeBlob(await opfsBlobName(path), bytes)
        }
        nextEntries[path] = { ...f }
      }

      for (const [path, s] of symlinkEntries) {
        const st = memFs.stat(path)
        if (st) {
          memFsVersionByPath.delete(path)
          memFs.rm(path, { recursive: true, force: true })
        }
        memFs.writeLink(path, s.target)
        nextEntries[path] = { ...s }
      }
    } finally {
      suppressChangeDepth--
    }

    currentManifest = {
      v: 1,
      updatedAt: Math.max(currentManifest.updatedAt, merged.updatedAt),
      entries: nextEntries,
    }
    if (opfsEnabled) {
      await opfs.writeManifest(currentManifest)
    }
    manifestRevision++
    post({ type: 'fs:changed', change: { type: 'write', path: '/' } })
    return true
  })
}

memFs.onChange((change) => {
  if (suppressChangeDepth > 0) return
  schedulePersist()
  post({ type: 'fs:changed', change })
})

let vm: KernelInstance | null = null
let pty: Pty | null = null
let ptyWriteChain: Promise<void> = Promise.resolve()

const listDir = (dirPath: string): FsEntryInfo[] => {
  const base = normalizePath(dirPath)
  const names = memFs.list(base)
  const entries: FsEntryInfo[] = []
  for (const name of names) {
    const full = base === '/' ? `/${name}` : `${base}/${name}`
    const st = memFs.stat(full)
    if (!st) continue
    entries.push({
      name,
      path: full,
      type: st.type,
      size: st.size ?? 0,
      mode: st.mode ?? (st.type === 'dir' ? 0o755 : 0o644),
      mtimeMs: st.mtimeMs ?? Date.now(),
      target: st.type === 'symlink' ? memFs.readlink(full) : undefined,
    })
  }
  entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1
    if (a.type !== 'dir' && b.type === 'dir') return 1
    return a.name.localeCompare(b.name)
  })
  return entries
}

async function bootVm(cols: number, rows: number): Promise<void> {
  ptyWriteChain = Promise.resolve()
  const support = await checkSupport()
  if (!support.ok) {
    post({ type: 'boot:unsupported', problems: support.problems, report: support })
    return
  }

  await hydrateFromOpfs()

  const bootStart = performance.now()
  let compileMs: number | null = null

  const kernel = await createKernel({
    distro: '/distros/alpine.erofs',
    net: createFknNetBackend(),
    mounts: {
      '/home/user/files': memFs,
    },
    memoryMiB: 512,
    consoleSize: { cols, rows },
    log: (message) => post({ type: 'log', message }),
    onProgress: (p) => {
      post({ type: 'boot:progress', stage: p.stage })
      if (p.stage === 'compiled') {
        compileMs = Math.round(p.ms)
      }
    },
  })

  vm = kernel
  const kernelReadyMs = Math.round(performance.now() - bootStart)

  const shell = await kernel.spawn(undefined, undefined, { cols, rows })
  pty = shell
  const spawnedMs = Math.round(performance.now() - bootStart)
  const stats = kernel.stats()

  const timings: BootTimings = {
    compileMs,
    kernelReadyMs,
    spawnedMs,
    firstOutputMs: null,
    memoryMiB: kernel.memoryMiB,
    cpus: stats.cpus,
    jit: true,
  }
  post({ type: 'boot:ready', timings })

  void (async () => {
    const reader = shell.output.getReader()
    let sawFirst = false
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          if (!sawFirst) {
            sawFirst = true
            post({ type: 'pty:first-output', ms: Math.round(performance.now() - bootStart) })
          }
          const copy = new Uint8Array(value)
          post({ type: 'pty:output', data: copy }, [copy.buffer])
        }
      }
    } finally {
      reader.releaseLock()
    }
  })()

  void shell.ended.then(
    (end) => post({ type: 'pty:exit', summary: JSON.stringify(end) }),
    (err: unknown) => post({ type: 'pty:exit', summary: err instanceof Error ? err.message : String(err) }),
  )
}

async function handleRpc(msg: Extract<MainToWorker, { type: 'rpc' }>): Promise<void> {
  try {
    let result: unknown
    switch (msg.method) {
      case 'fs:list':
        result = listDir(msg.path)
        break
      case 'fs:read':
        result = memFs.readFile(normalizePath(msg.path))
        break
      case 'fs:write':
        memFs.writeFile(
          normalizePath(msg.path),
          msg.data,
          msg.mode !== undefined ? { mode: msg.mode } : undefined,
        )
        schedulePersist()
        result = true
        break
      case 'fs:mkdir':
        memFs.mkdirp(normalizePath(msg.path), msg.mode !== undefined ? { mode: msg.mode } : undefined)
        schedulePersist()
        result = true
        break
      case 'fs:rm':
        memFs.rm(normalizePath(msg.path), { recursive: true, force: true })
        schedulePersist()
        result = true
        break
      case 'fs:rename':
        memFs.move(normalizePath(msg.from), normalizePath(msg.to))
        schedulePersist()
        result = true
        break
      case 'fs:chmod':
        memFs.setattr(normalizePath(msg.path), { mode: msg.mode })
        schedulePersist()
        result = true
        break
      case 'fs:flush':
        result = await flushPersist()
        break
      case 'fs:applyRemote':
        result = await applyRemoteManifest(msg.merged, msg.files)
        break
      case 'net:ready':
        await warmFknDataPlane()
        result = true
        break
      case 'exec': {
        if (!vm) throw new Error('Kernel is not booted yet')
        result = await vm.exec(msg.cmd, msg.args, msg.opts)
        break
      }
      case 'shutdown': {
        await flushPersist()
        if (vm) {
          await vm.stop({ code: 0, reason: 'reset' })
          vm = null
          pty = null
          ptyWriteChain = Promise.resolve()
        }
        result = true
        break
      }
    }
    if (result instanceof Uint8Array) {
      const copy = new Uint8Array(result)
      post({ type: 'rpc:result', id: msg.id, ok: true, result: copy }, [copy.buffer])
    } else {
      post({ type: 'rpc:result', id: msg.id, ok: true, result })
    }
  } catch (err: unknown) {
    post({
      type: 'rpc:result',
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

self.addEventListener('message', (event: MessageEvent<MainToWorker>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'boot') {
    void bootVm(msg.cols, msg.rows).catch((err: unknown) => {
      post({
        type: 'boot:error',
        message: err instanceof Error ? err.message : String(err),
      })
    })
    return
  }
  if (msg.type === 'pty:input') {
    const target = pty
    if (target) {
      const data = msg.data
      ptyWriteChain = ptyWriteChain
        .then(() => target.write(data))
        .catch((err: unknown) => {
          post({
            type: 'log',
            message: `pty write failed: ${err instanceof Error ? err.message : String(err)}`,
          })
        })
    }
    return
  }
  if (msg.type === 'pty:resize') {
    if (pty) {
      pty.resize(msg.cols, msg.rows)
    }
    return
  }
  if (msg.type === 'rpc') {
    void handleRpc(msg)
  }
})
