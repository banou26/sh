import { isManifestValid, type PersistedManifest } from './manifest.ts'

const ROOT_DIR = 'sh-v1'
const BLOBS_DIR = 'blobs'
const SLOT_A = 'meta-a.json'
const SLOT_B = 'meta-b.json'
const LEGACY_META_FILE = 'meta.json'
const OPFS_LOCK_NAME = 'sh-opfs-v1'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

type SyncHandleCapable = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<FileSystemSyncAccessHandle>
}

export type ManifestReadResult =
  | { kind: 'empty' }
  | { kind: 'ok'; manifest: PersistedManifest; gen: number }
  | { kind: 'corrupt' }

export interface WorkspaceBlobStore {
  available(): Promise<boolean>
  withLock<T>(fn: () => Promise<T>): Promise<T>
  readManifest(): Promise<ManifestReadResult>
  writeManifest(manifest: PersistedManifest, gen: number): Promise<void>
  readBlob(blobName: string): Promise<Uint8Array | null>
  writeBlob(blobName: string, data: Uint8Array): Promise<void>
  deleteBlob(blobName: string): Promise<void>
  listBlobs(): Promise<string[]>
  /** While subscribed, announces this store's manifest commits to other tabs and calls `listener` on theirs. */
  watchCommits(listener: () => void): () => void
}

type StoredSlot = {
  v: 1
  gen: number
  manifest: PersistedManifest
}

const isSlotValid = (raw: unknown): raw is StoredSlot => {
  if (!raw || typeof raw !== 'object') return false
  const s = raw as Record<string, unknown>
  return (
    s.v === 1 &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    isManifestValid(s.manifest)
  )
}

export class OpfsStore implements WorkspaceBlobStore {
  #ioChain: Promise<unknown> = Promise.resolve()
  #lockChain: Promise<unknown> = Promise.resolve()
  #commits: BroadcastChannel | null = null

  #enqueueIo<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#ioChain.then(fn, fn)
    this.#ioChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
      if (locks && typeof locks.request === 'function') {
        let entered = false
        try {
          return await locks.request(OPFS_LOCK_NAME, async () => {
            entered = true
            return await fn()
          })
        } catch (err) {
          if (!entered) return await fn()
          throw err
        }
      }
      return await fn()
    }
    const next = this.#lockChain.then(run, run)
    this.#lockChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async available(): Promise<boolean> {
    try {
      if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return false
      await navigator.storage.getDirectory()
      return true
    } catch {
      return false
    }
  }

  async #dirs(create: boolean): Promise<{ root: FileSystemDirectoryHandle; blobs: FileSystemDirectoryHandle }> {
    const storageRoot = await navigator.storage.getDirectory()
    const root = await storageRoot.getDirectoryHandle(ROOT_DIR, { create })
    const blobs = await root.getDirectoryHandle(BLOBS_DIR, { create })
    return { root, blobs }
  }

  async #writeFileBytes(handle: SyncHandleCapable, bytes: Uint8Array): Promise<void> {
    if (typeof handle.createSyncAccessHandle === 'function') {
      const access = await handle.createSyncAccessHandle()
      try {
        access.truncate(0)
        if (bytes.byteLength > 0) {
          access.write(bytes, { at: 0 })
        }
        access.flush()
      } finally {
        access.close()
      }
      return
    }
    const writable = await handle.createWritable({ keepExistingData: false })
    try {
      if (bytes.byteLength > 0) {
        await writable.write(new Uint8Array(bytes))
      }
    } finally {
      await writable.close()
    }
  }

  async #readFileBytes(dir: FileSystemDirectoryHandle, name: string): Promise<Uint8Array | null> {
    try {
      const handle = await dir.getFileHandle(name)
      const file = await handle.getFile()
      return new Uint8Array(await file.arrayBuffer())
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') return null
      throw err
    }
  }

  readManifest(): Promise<ManifestReadResult> {
    return this.#enqueueIo(async () => {
      let root: FileSystemDirectoryHandle
      try {
        const dirs = await this.#dirs(false)
        root = dirs.root
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return { kind: 'empty' }
        throw err
      }

      const [bytesA, bytesB] = await Promise.all([
        this.#readFileBytes(root, SLOT_A),
        this.#readFileBytes(root, SLOT_B),
      ])

      const parsedSlots: StoredSlot[] = []
      for (const rawBytes of [bytesA, bytesB]) {
        if (!rawBytes) continue
        try {
          const parsed: unknown = JSON.parse(textDecoder.decode(rawBytes))
          if (isSlotValid(parsed)) {
            parsedSlots.push(parsed)
          }
        } catch {}
      }

      if (parsedSlots.length > 0) {
        parsedSlots.sort((a, b) => b.gen - a.gen)
        return { kind: 'ok', manifest: parsedSlots[0].manifest, gen: parsedSlots[0].gen }
      }

      if (bytesA !== null || bytesB !== null) {
        return { kind: 'corrupt' }
      }

      const bytesLegacy = await this.#readFileBytes(root, LEGACY_META_FILE)
      if (!bytesLegacy) return { kind: 'empty' }
      try {
        const parsed: unknown = JSON.parse(textDecoder.decode(bytesLegacy))
        return isManifestValid(parsed) ? { kind: 'ok', manifest: parsed, gen: 0 } : { kind: 'corrupt' }
      } catch {
        return { kind: 'corrupt' }
      }
    })
  }

  writeManifest(manifest: PersistedManifest, gen: number): Promise<void> {
    return this.#enqueueIo(async () => {
      const { root } = await this.#dirs(true)
      const slotName = gen % 2 === 1 ? SLOT_A : SLOT_B
      const slot: StoredSlot = { v: 1, gen, manifest }
      const handle = (await root.getFileHandle(slotName, { create: true })) as SyncHandleCapable
      await this.#writeFileBytes(handle, textEncoder.encode(JSON.stringify(slot)))
      this.#commits?.postMessage(gen)
    })
  }

  watchCommits(listener: () => void): () => void {
    const channel = new BroadcastChannel(OPFS_LOCK_NAME)
    channel.onmessage = () => listener()
    this.#commits = channel
    return () => {
      channel.close()
      this.#commits = null
    }
  }

  readBlob(blobName: string): Promise<Uint8Array | null> {
    return this.#enqueueIo(async () => {
      try {
        const { blobs } = await this.#dirs(false)
        return await this.#readFileBytes(blobs, blobName)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return null
        throw err
      }
    })
  }

  writeBlob(blobName: string, data: Uint8Array): Promise<void> {
    return this.#enqueueIo(async () => {
      const { blobs } = await this.#dirs(true)
      const handle = (await blobs.getFileHandle(blobName, { create: true })) as SyncHandleCapable
      // Blob names are content hashes, so an existing blob of the right size already holds these bytes, and a
      // manifest may reference it: rewriting it in place would truncate it first, and a crash there loses that file.
      if ((await handle.getFile()).size === data.byteLength) return
      await this.#writeFileBytes(handle, data)
    })
  }

  listBlobs(): Promise<string[]> {
    return this.#enqueueIo(async () => {
      const { blobs } = await this.#dirs(true)
      const names: string[] = []
      for await (const name of blobs.keys()) names.push(name)
      return names
    })
  }

  deleteBlob(blobName: string): Promise<void> {
    return this.#enqueueIo(async () => {
      try {
        const { blobs } = await this.#dirs(false)
        await blobs.removeEntry(blobName)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return
        throw err
      }
    })
  }
}
