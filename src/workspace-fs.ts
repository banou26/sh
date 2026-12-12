import type { MemoryFs, MemoryFsChange } from 'unkernel/web'

import {
  cloneManifest,
  createCloudBlobKey,
  DEFAULT_SEED_TIMESTAMP,
  entriesEqual,
  entryTimestamp,
  mergeManifests,
  normalizePath,
  opfsBlobNameForHash,
  parentPath,
  pathDepth,
  sha256Hex,
  type PersistedEntry,
  type PersistedFileEntry,
  type PersistedManifest,
} from './manifest.ts'
import type { ManifestReadResult, WorkspaceBlobStore } from './opfs-store.ts'
import type { FlushResult, RemoteFilePayload } from './protocol.ts'

export const PERSIST_DEBOUNCE_MS = 150
export const DEFAULT_SEED_FILE = '/hello.txt'
export const DEFAULT_SEED_TEXT = 'hello from sh.fkn.app 9p mount\n'

const textEncoder = new TextEncoder()

type LiveNode =
  | { type: 'file'; mode: number; size: number; mtimeMs: number; ino: number | bigint; version: number }
  | { type: 'dir'; mode: number; mtimeMs: number }
  | { type: 'symlink'; mode: number; mtimeMs: number; target: string }

// The hash is part of the stamp, so a stamp left by a persist that never committed cannot vouch for the old entry.
const stampForNode = (node: { ino: number | bigint; version: number }, sha256: string): string =>
  `${node.ino}:${node.version}:${sha256}`

const manifestsEquivalent = (a: PersistedManifest, b: PersistedManifest): boolean => {
  if (a.workspaceId !== b.workspaceId) return false
  const keys = new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])
  for (const k of keys) {
    if (!entriesEqual(a.entries[k], b.entries[k])) return false
  }
  return true
}

export interface WorkspaceEngineOptions {
  onPersisted?: (revision: number) => void
  onChanged?: (change: MemoryFsChange) => void
  onLog?: (message: string) => void
}

export interface WorkspaceEngine {
  isOpfsEnabled(): boolean
  getLastOpfsGen(): number
  getManifestSnapshot(): PersistedManifest
  hydrate(): Promise<void>
  persistNow(): Promise<boolean>
  flush(): Promise<FlushResult>
  schedulePersist(): void
  applyRemote(merged: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean>
  replaceRemote(manifest: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean>
  dispose(): void
}

export function createWorkspaceEngine(
  memFs: MemoryFs,
  store: WorkspaceBlobStore,
  opts: WorkspaceEngineOptions = {},
): WorkspaceEngine {
  let opfsEnabled = false
  let blobsSwept = false
  let lastOpfsGen = 0
  let currentManifest: PersistedManifest = { v: 1, updatedAt: 0, entries: {} }
  const memFsStampByPath = new Map<string, string>()
  let manifestRevision = 0
  let suppressChangeDepth = 0
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let serializeChain: Promise<void> = Promise.resolve()

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = serializeChain.then(fn, fn)
    serializeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const disableOpfs = (context: string, err: unknown): void => {
    if (!opfsEnabled) return
    opfsEnabled = false
    const message = err instanceof Error ? err.message : String(err)
    opts.onLog?.(`OPFS disabled (${context}): ${message}`)
  }

  const withOpfs = async <T>(context: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (!opfsEnabled) return undefined
    try {
      return await fn()
    } catch (err) {
      disableOpfs(context, err)
      return undefined
    }
  }

  const runWithOpfsLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!opfsEnabled) return await fn()
    return await store.withLock(fn)
  }

  const resetMemFs = (): void => {
    for (const name of memFs.list('/')) {
      memFs.rm(`/${name}`, { recursive: true, force: true })
    }
  }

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
            ino: st.ino ?? -1,
            version: st.version ?? 0,
          })
        }
      }
    }
    walk('/')
    return tree
  }

  const restoreDirsDeepestFirst = (entries: Record<string, PersistedEntry>): void => {
    const dirs = Object.entries(entries)
      .filter((pair): pair is [string, Extract<PersistedEntry, { type: 'dir' }>] => pair[1].type === 'dir')
      .sort(([a], [b]) => pathDepth(b) - pathDepth(a) || b.localeCompare(a))
    for (const [path, d] of dirs) {
      const st = memFs.stat(path)
      if (st?.type === 'dir') {
        memFs.setattr(path, { mode: d.mode, mtimeMs: d.mtimeMs })
      }
    }
  }

  const gcOrphanOpfsBlobs = async (
    prevEntries: Record<string, PersistedEntry>,
    nextEntries: Record<string, PersistedEntry>,
  ): Promise<void> => {
    if (!opfsEnabled) return
    const referencedHashes = new Set<string>()
    for (const entry of Object.values(nextEntries)) {
      if (entry.type === 'file') referencedHashes.add(entry.sha256)
    }
    const candidates = new Set<string>()
    // The first commit of a session also collects what a failed or interrupted persist left behind. Later commits
    // check only the previous manifest's blobs: listing 10,000 OPFS entries takes about 1 s in WebKit.
    if (!blobsSwept) {
      blobsSwept = true
      for (const name of (await withOpfs('listBlobs', () => store.listBlobs())) ?? []) candidates.add(name)
    }
    for (const entry of Object.values(prevEntries)) {
      if (entry.type === 'file') candidates.add(entry.sha256)
    }
    for (const hash of candidates) {
      if (referencedHashes.has(hash)) continue
      await withOpfs(`deleteBlob ${hash}`, () => store.deleteBlob(opfsBlobNameForHash(hash)))
    }
  }

  const writeManifestToOpfsAndGc = async (
    context: string,
    prevEntries: Record<string, PersistedEntry>,
    knownDisk?: ManifestReadResult,
  ): Promise<void> => {
    if (!opfsEnabled) return
    const disk =
      knownDisk ?? (await withOpfs(`readManifest before ${context}`, () => store.readManifest()))
    if (disk?.kind === 'corrupt') {
      disableOpfs(`corrupt manifest before ${context}`, new Error('Existing OPFS manifest is corrupt'))
      return
    }
    if (!opfsEnabled) return
    const diskGen = disk?.kind === 'ok' ? disk.gen : lastOpfsGen
    const nextGen = Math.max(lastOpfsGen, diskGen) + 1
    const writeOk = await withOpfs(`writeManifest in ${context}`, async () => {
      await store.writeManifest(currentManifest, nextGen)
      return true
    })
    if (writeOk) {
      lastOpfsGen = nextGen
      await gcOrphanOpfsBlobs(prevEntries, currentManifest.entries)
    }
  }

  const readVerifiedOpfsBlob = async (path: string, expectedSha256: string): Promise<Uint8Array | null> => {
    const bytes = await withOpfs(`readBlob ${path}`, () => store.readBlob(opfsBlobNameForHash(expectedSha256)))
    if (!bytes) return null
    const actualSha256 = await sha256Hex(bytes)
    if (actualSha256 !== expectedSha256) {
      opts.onLog?.(`OPFS blob hash mismatch for ${path}`)
      return null
    }
    return bytes
  }

  const writeTreeEntries = async (
    entries: Record<string, PersistedEntry>,
    pathsToApply: Iterable<string>,
    readBytesForFile: (
      path: string,
      entry: Extract<PersistedEntry, { type: 'file' }>,
    ) => Promise<Uint8Array | null>,
    missingFileBehavior: 'drop-entry' | 'skip-update',
    workingEntries: Record<string, PersistedEntry>,
    writeBlobsToOpfs: boolean,
  ): Promise<boolean> => {
    const deletedPaths: string[] = []
    const dirEntries: Array<[string, Extract<PersistedEntry, { type: 'dir' }>]> = []
    const fileEntries: Array<[string, Extract<PersistedEntry, { type: 'file' }>]> = []
    const symlinkEntries: Array<[string, Extract<PersistedEntry, { type: 'symlink' }>]> = []

    for (const path of pathsToApply) {
      const e = entries[path]
      if (!e) continue
      if (e.type === 'deleted') deletedPaths.push(path)
      else if (e.type === 'dir') dirEntries.push([path, e])
      else if (e.type === 'file') fileEntries.push([path, e])
      else symlinkEntries.push([path, e])
    }

    const resolvedFiles: Array<{ path: string; entry: PersistedFileEntry; bytes: Uint8Array }> = []
    for (const [path, f] of fileEntries) {
      const bytes = await readBytesForFile(path, f)
      if (!bytes) {
        if (missingFileBehavior === 'drop-entry') {
          delete workingEntries[path]
          memFsStampByPath.delete(path)
        }
        continue
      }
      resolvedFiles.push({ path, entry: f, bytes })
    }

    let wroteAnything = false
    suppressChangeDepth++
    try {
      deletedPaths.sort((a, b) => pathDepth(b) - pathDepth(a) || b.localeCompare(a))
      for (const path of deletedPaths) {
        memFsStampByPath.delete(path)
        if (memFs.stat(path)) {
          memFs.rm(path, { recursive: true, force: true })
          wroteAnything = true
        }
        workingEntries[path] = { ...entries[path] }
      }

      dirEntries.sort(([a], [b]) => pathDepth(a) - pathDepth(b) || a.localeCompare(b))
      for (const [path, d] of dirEntries) {
        const st = memFs.stat(path)
        if (st && st.type !== 'dir') {
          memFsStampByPath.delete(path)
          memFs.rm(path, { recursive: true, force: true })
        }
        memFs.mkdirp(path, { mode: d.mode })
        workingEntries[path] = { ...d }
        wroteAnything = true
      }

      for (const { path, entry: f, bytes } of resolvedFiles) {
        const st = memFs.stat(path)
        if (st && st.type !== 'file') {
          memFsStampByPath.delete(path)
          memFs.rm(path, { recursive: true, force: true })
        }
        const parent = parentPath(path)
        if (parent !== '/') memFs.mkdirp(parent)
        memFs.writeFile(path, bytes, { mode: f.mode })
        memFs.setattr(path, { mode: f.mode, mtimeMs: f.mtimeMs })
        const updatedSt = memFs.stat(path)
        if (updatedSt) {
          memFsStampByPath.set(
            path,
            stampForNode({ ino: updatedSt.ino ?? -1, version: updatedSt.version ?? 0 }, f.sha256),
          )
        }
        workingEntries[path] = { ...f }
        wroteAnything = true
      }

      for (const [path, s] of symlinkEntries) {
        const st = memFs.stat(path)
        if (st) {
          memFsStampByPath.delete(path)
          memFs.rm(path, { recursive: true, force: true })
        }
        const parent = parentPath(path)
        if (parent !== '/') memFs.mkdirp(parent)
        memFs.writeLink(path, s.target)
        memFs.setattr(path, { mode: s.mode, mtimeMs: s.mtimeMs })
        workingEntries[path] = { ...s }
        wroteAnything = true
      }

      // Restore directory modes and mtimes deepest-first after files/symlinks touch parent mtimes.
      restoreDirsDeepestFirst(workingEntries)
    } finally {
      suppressChangeDepth--
    }

    if (writeBlobsToOpfs && opfsEnabled) {
      for (const { path, entry: f, bytes } of resolvedFiles) {
        await withOpfs(`writeBlob ${path}`, () => store.writeBlob(opfsBlobNameForHash(f.sha256), bytes))
      }
    }
    return wroteAnything
  }

  const adoptManifestIntoMemFs = async (manifest: PersistedManifest): Promise<Record<string, PersistedEntry>> => {
    const workingEntries: Record<string, PersistedEntry> = {}
    for (const [path, entry] of Object.entries(manifest.entries)) {
      if (entry.type === 'deleted') {
        workingEntries[path] = { ...entry }
      }
    }
    suppressChangeDepth++
    try {
      resetMemFs()
      memFsStampByPath.clear()
    } finally {
      suppressChangeDepth--
    }
    await writeTreeEntries(
      manifest.entries,
      Object.keys(manifest.entries).filter((p) => manifest.entries[p]?.type !== 'deleted'),
      async (path, f) => {
        const bytes = await readVerifiedOpfsBlob(path, f.sha256)
        if (!bytes) {
          opts.onLog?.(`missing or corrupt OPFS blob during hydration: ${path}`)
          return null
        }
        return bytes
      },
      'drop-entry',
      workingEntries,
      false,
    )
    return workingEntries
  }

  const persistLocked = async (): Promise<boolean> => {
    const now = Date.now()
    // A change always supersedes the version it was made from, even when that version came from a clock ahead of ours.
    const stampAfter = (prev: PersistedEntry | undefined): number =>
      prev ? Math.max(now, entryTimestamp(prev) + 1) : now
    const live = collectLiveTree()
    const tabEntries: Record<string, PersistedEntry> = {}
    const pendingBlobs: Array<{ sha256: string; bytes: Uint8Array; path: string }> = []
    let localChanged = false

    for (const [path, node] of live) {
      const prev = currentManifest.entries[path]
      if (node.type === 'file') {
        if (
          prev?.type === 'file' &&
          memFsStampByPath.get(path) === stampForNode(node, prev.sha256) &&
          prev.mode === node.mode &&
          prev.size === node.size &&
          prev.mtimeMs === node.mtimeMs
        ) {
          tabEntries[path] = prev
          continue
        }

        // The guest runs during each hash, so a later path of the snapshot can be gone or retyped by now: its change
        // event schedules the next persist.
        if (memFs.stat(path)?.type !== 'file') {
          if (prev) tabEntries[path] = prev
          continue
        }
        const bytes = memFs.readFile(path)
        const hash = await sha256Hex(bytes)
        if (prev?.type === 'file' && prev.sha256 === hash) {
          const sameMeta =
            prev.mode === node.mode &&
            prev.size === node.size &&
            prev.mtimeMs === node.mtimeMs
          tabEntries[path] = sameMeta
            ? prev
            : {
                type: 'file',
                mode: node.mode,
                size: node.size,
                mtimeMs: node.mtimeMs,
                updatedAt: stampAfter(prev),
                sha256: hash,
                blobKey: prev.blobKey,
              }
          if (!sameMeta) localChanged = true
        } else {
          pendingBlobs.push({ sha256: hash, bytes, path })
          tabEntries[path] = {
            type: 'file',
            mode: node.mode,
            size: node.size,
            mtimeMs: node.mtimeMs,
            updatedAt: stampAfter(prev),
            sha256: hash,
            blobKey: createCloudBlobKey(),
          }
          localChanged = true
        }
        memFsStampByPath.set(path, stampForNode(node, hash))
      } else if (node.type === 'dir') {
        if (prev?.type === 'dir' && prev.mode === node.mode && prev.mtimeMs === node.mtimeMs) {
          tabEntries[path] = prev
        } else {
          tabEntries[path] = {
            type: 'dir',
            mode: node.mode,
            mtimeMs: node.mtimeMs,
            updatedAt: stampAfter(prev),
          }
          localChanged = true
        }
      } else {
        if (
          prev?.type === 'symlink' &&
          prev.target === node.target &&
          prev.mode === node.mode &&
          prev.mtimeMs === node.mtimeMs
        ) {
          tabEntries[path] = prev
        } else {
          tabEntries[path] = {
            type: 'symlink',
            target: node.target,
            mode: node.mode,
            mtimeMs: node.mtimeMs,
            updatedAt: stampAfter(prev),
          }
          localChanged = true
        }
      }
    }

    for (const [path, prev] of Object.entries(currentManifest.entries)) {
      if (live.has(path)) continue
      memFsStampByPath.delete(path)
      if (prev.type === 'deleted') {
        tabEntries[path] = prev
        continue
      }
      tabEntries[path] = { type: 'deleted', deletedAt: stampAfter(prev) }
      localChanged = true
    }

    const disk = opfsEnabled
      ? await withOpfs('readManifest on persist', () => store.readManifest())
      : undefined

    if (disk?.kind === 'corrupt') {
      disableOpfs('corrupt manifest on persist', new Error('Existing OPFS manifest is corrupt'))
    }

    const diskOk = disk?.kind === 'ok' ? disk : null
    const diskNewer = diskOk !== null && diskOk.gen > lastOpfsGen

    if (!localChanged && !diskNewer) {
      return false
    }

    // If another tab switched accounts and wrote a different workspaceId, replace this tab instead of merging.
    if (
      diskNewer &&
      diskOk &&
      currentManifest.workspaceId !== undefined &&
      diskOk.manifest.workspaceId !== undefined &&
      diskOk.manifest.workspaceId !== currentManifest.workspaceId
    ) {
      const workingEntries = await adoptManifestIntoMemFs(diskOk.manifest)
      currentManifest = {
        v: 1,
        updatedAt: diskOk.manifest.updatedAt,
        workspaceId: diskOk.manifest.workspaceId,
        entries: workingEntries,
      }
      lastOpfsGen = diskOk.gen
      manifestRevision++
      opts.onChanged?.({ type: 'write', path: '/' })
      return true
    }

    if (opfsEnabled) {
      for (const blob of pendingBlobs) {
        await withOpfs(`writeBlob ${blob.path}`, () =>
          store.writeBlob(opfsBlobNameForHash(blob.sha256), blob.bytes),
        )
      }
    }

    const prevEntriesBeforeWrite: Record<string, PersistedEntry> = { ...currentManifest.entries }
    let nextManifest: PersistedManifest = {
      v: 1,
      updatedAt: localChanged ? now : currentManifest.updatedAt,
      ...(currentManifest.workspaceId !== undefined
        ? { workspaceId: currentManifest.workspaceId }
        : {}),
      entries: tabEntries,
    }

    if (diskNewer && diskOk) {
      Object.assign(prevEntriesBeforeWrite, diskOk.manifest.entries)
      const diff = mergeManifests(nextManifest, diskOk.manifest, now)
      nextManifest = cloneManifest(diff.merged)
      if (diff.toApplyLocally.length > 0) {
        await writeTreeEntries(
          nextManifest.entries,
          diff.toApplyLocally,
          (path, f) => readVerifiedOpfsBlob(path, f.sha256),
          'drop-entry',
          nextManifest.entries,
          false,
        )
      }
      if (!localChanged && manifestsEquivalent(nextManifest, diskOk.manifest)) {
        currentManifest = nextManifest
        lastOpfsGen = diskOk.gen
        manifestRevision++
        opts.onChanged?.({ type: 'write', path: '/' })
        return true
      }
    }

    currentManifest = nextManifest
    await writeManifestToOpfsAndGc('persist', prevEntriesBeforeWrite, disk)

    manifestRevision++
    if (localChanged) {
      opts.onPersisted?.(manifestRevision)
    }
    if (diskNewer) {
      opts.onChanged?.({ type: 'write', path: '/' })
    }
    return true
  }

  const hydrate = async (): Promise<void> => {
    await runSerialized(async () => {
      opfsEnabled = await store.available().catch(() => false)
      await runWithOpfsLock(async () => {
        const loaded = opfsEnabled
          ? await withOpfs('readManifest on boot', () => store.readManifest())
          : undefined

        if (loaded?.kind === 'corrupt') {
          disableOpfs('corrupt manifest on boot', new Error('Existing OPFS manifest is corrupt'))
        }

        if (!loaded || loaded.kind === 'empty' || loaded.kind === 'corrupt') {
          const seedBytes = textEncoder.encode(DEFAULT_SEED_TEXT)
          const hash = await sha256Hex(seedBytes)
          const seedEntry: PersistedEntry = {
            type: 'file',
            mode: 0o644,
            size: seedBytes.byteLength,
            mtimeMs: DEFAULT_SEED_TIMESTAMP,
            updatedAt: DEFAULT_SEED_TIMESTAMP,
            sha256: hash,
            blobKey: createCloudBlobKey(),
          }

          suppressChangeDepth++
          try {
            resetMemFs()
            memFsStampByPath.clear()
            memFs.writeFile(DEFAULT_SEED_FILE, seedBytes, { mode: 0o644 })
            memFs.setattr(DEFAULT_SEED_FILE, { mode: 0o644, mtimeMs: DEFAULT_SEED_TIMESTAMP })
            const seedSt = memFs.stat(DEFAULT_SEED_FILE)
            if (seedSt) {
              memFsStampByPath.set(
                DEFAULT_SEED_FILE,
                stampForNode({ ino: seedSt.ino ?? -1, version: seedSt.version ?? 0 }, hash),
              )
            }
          } finally {
            suppressChangeDepth--
          }

          currentManifest = {
            v: 1,
            updatedAt: DEFAULT_SEED_TIMESTAMP,
            entries: {
              [DEFAULT_SEED_FILE]: seedEntry,
            },
          }

          if (opfsEnabled) {
            const wrote = await withOpfs('write initial seed', async () => {
              await store.writeBlob(opfsBlobNameForHash(hash), seedBytes)
              await store.writeManifest(currentManifest, 1)
              return true
            })
            if (wrote) lastOpfsGen = 1
          }
          return
        }

        lastOpfsGen = loaded.gen
        const workingEntries = await adoptManifestIntoMemFs(loaded.manifest)
        currentManifest = {
          v: 1,
          updatedAt: loaded.manifest.updatedAt,
          ...(loaded.manifest.workspaceId !== undefined
            ? { workspaceId: loaded.manifest.workspaceId }
            : {}),
          entries: workingEntries,
        }
      })
    })
  }

  const applyRemote = async (
    merged: PersistedManifest,
    files: RemoteFilePayload[],
  ): Promise<boolean> => {
    return runSerialized(async () => {
      return await runWithOpfsLock(async () => {
        await persistLocked()

        const fileBytesByPath = new Map<string, Uint8Array>()
        for (const item of files) {
          fileBytesByPath.set(normalizePath(item.path), item.data)
        }

        const prevEntries: Record<string, PersistedEntry> = { ...currentManifest.entries }
        const nextEntries: Record<string, PersistedEntry> = { ...currentManifest.entries }
        const pathsToApply: string[] = []
        let prunedExpired = false

        for (const [path, win] of Object.entries(merged.entries)) {
          const cur = currentManifest.entries[path]
          if (entriesEqual(win, cur)) continue
          if (cur && entryTimestamp(cur) > entryTimestamp(win)) continue

          if (win.type === 'deleted' && cur?.type === 'dir') {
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
          pathsToApply.push(path)
        }

        for (const path of Object.keys(nextEntries)) {
          if (!(path in merged.entries) && nextEntries[path].type === 'deleted') {
            delete nextEntries[path]
            prunedExpired = true
          }
        }

        const wrote =
          pathsToApply.length > 0
            ? await writeTreeEntries(
                merged.entries,
                pathsToApply,
                async (path, f) => {
                  const supplied = fileBytesByPath.get(path)
                  if (supplied) return supplied
                  const cur = currentManifest.entries[path]
                  if (cur?.type === 'file' && cur.sha256 === f.sha256 && memFs.exists(path)) {
                    return memFs.readFile(path)
                  }
                  return null
                },
                'skip-update',
                nextEntries,
                true,
              )
            : false

        const nextWorkspaceId = merged.workspaceId ?? currentManifest.workspaceId
        const workspaceIdChanged = nextWorkspaceId !== currentManifest.workspaceId
        if (!wrote && !prunedExpired && !workspaceIdChanged) {
          return false
        }

        currentManifest = {
          v: 1,
          updatedAt: Math.max(currentManifest.updatedAt, merged.updatedAt),
          ...(nextWorkspaceId !== undefined ? { workspaceId: nextWorkspaceId } : {}),
          entries: nextEntries,
        }

        await writeManifestToOpfsAndGc('applyRemote', prevEntries)

        manifestRevision++
        if (wrote) {
          opts.onChanged?.({ type: 'write', path: '/' })
        }
        return true
      })
    })
  }

  const replaceRemote = async (
    manifest: PersistedManifest,
    files: RemoteFilePayload[],
  ): Promise<boolean> => {
    return runSerialized(async () => {
      if (persistTimer !== null) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      return await runWithOpfsLock(async () => {
        const fileBytesByPath = new Map<string, Uint8Array>()
        for (const item of files) {
          fileBytesByPath.set(normalizePath(item.path), item.data)
        }

        const prevEntries: Record<string, PersistedEntry> = { ...currentManifest.entries }
        const workingEntries: Record<string, PersistedEntry> = {}
        for (const [path, entry] of Object.entries(manifest.entries)) {
          if (entry.type === 'deleted') {
            workingEntries[path] = { ...entry }
          }
        }

        suppressChangeDepth++
        try {
          resetMemFs()
          memFsStampByPath.clear()
        } finally {
          suppressChangeDepth--
        }

        await writeTreeEntries(
          manifest.entries,
          Object.keys(manifest.entries).filter((p) => manifest.entries[p]?.type !== 'deleted'),
          async (path) => fileBytesByPath.get(path) ?? null,
          'drop-entry',
          workingEntries,
          true,
        )

        currentManifest = {
          v: 1,
          updatedAt: manifest.updatedAt,
          ...(manifest.workspaceId !== undefined ? { workspaceId: manifest.workspaceId } : {}),
          entries: workingEntries,
        }

        const disk = opfsEnabled
          ? await withOpfs('readManifest before replaceRemote', () => store.readManifest())
          : undefined
        if (disk?.kind === 'ok') {
          Object.assign(prevEntries, disk.manifest.entries)
        }

        await writeManifestToOpfsAndGc('replaceRemote', prevEntries, disk)

        manifestRevision++
        opts.onChanged?.({ type: 'write', path: '/' })
        return true
      })
    })
  }

  const persistNow = (): Promise<boolean> =>
    runSerialized(() => runWithOpfsLock(() => persistLocked()))

  const flush = (): Promise<FlushResult> => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    return runSerialized(() =>
      runWithOpfsLock(async () => {
        await persistLocked()
        return { manifest: cloneManifest(currentManifest), revision: manifestRevision }
      }),
    )
  }

  const persistInBackground = (): void => {
    void persistNow().catch((err: unknown) => {
      opts.onLog?.(`persist failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const schedulePersist = (): void => {
    if (persistTimer !== null) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistInBackground()
    }, PERSIST_DEBOUNCE_MS)
  }

  // Another tab committed: merge its generation now, before this tab's next write builds on stale files.
  const unwatchCommits = store.watchCommits(persistInBackground)

  const unsubChange = memFs.onChange((change) => {
    if (suppressChangeDepth > 0) return
    schedulePersist()
    opts.onChanged?.(change)
  })

  return {
    isOpfsEnabled: () => opfsEnabled,
    getLastOpfsGen: () => lastOpfsGen,
    getManifestSnapshot: () => cloneManifest(currentManifest),
    hydrate,
    persistNow,
    flush,
    schedulePersist,
    applyRemote,
    replaceRemote,
    dispose: () => {
      if (persistTimer !== null) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      unsubChange()
      unwatchCommits()
    },
  }
}
