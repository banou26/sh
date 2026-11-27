import { isManifestValid, type PersistedManifest } from './manifest.ts'

const ROOT_DIR = 'sh-v1'
const BLOBS_DIR = 'blobs'
const META_FILE = 'meta.json'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

type SyncHandleCapable = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<FileSystemSyncAccessHandle>
}

export class OpfsStore {
  #chain: Promise<unknown> = Promise.resolve()

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(fn, fn)
    this.#chain = next.then(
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

  readManifest(): Promise<PersistedManifest | null> {
    return this.#enqueue(async () => {
      let root: FileSystemDirectoryHandle
      try {
        const dirs = await this.#dirs(false)
        root = dirs.root
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return null
        throw err
      }
      const bytes = await this.#readFileBytes(root, META_FILE)
      if (!bytes) return null
      try {
        const parsed: unknown = JSON.parse(textDecoder.decode(bytes))
        return isManifestValid(parsed) ? parsed : null
      } catch {
        return null
      }
    })
  }

  writeManifest(manifest: PersistedManifest): Promise<void> {
    return this.#enqueue(async () => {
      const { root } = await this.#dirs(true)
      const handle = (await root.getFileHandle(META_FILE, { create: true })) as SyncHandleCapable
      await this.#writeFileBytes(handle, textEncoder.encode(JSON.stringify(manifest)))
    })
  }

  readBlob(blobName: string): Promise<Uint8Array | null> {
    return this.#enqueue(async () => {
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
    return this.#enqueue(async () => {
      const { blobs } = await this.#dirs(true)
      const handle = (await blobs.getFileHandle(blobName, { create: true })) as SyncHandleCapable
      await this.#writeFileBytes(handle, data)
    })
  }

  deleteBlob(blobName: string): Promise<void> {
    return this.#enqueue(async () => {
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
