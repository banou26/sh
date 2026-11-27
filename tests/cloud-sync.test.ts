import { describe, expect, it } from 'vitest'

import { createCloudSyncController, parseManifestBytes, type CloudState, type CloudStoragePort } from '../src/cloud-sync.ts'
import {
  cloudBlobKeyForPath,
  entriesEqual,
  MAX_CLOUD_OBJECT_BYTES,
  opfsBlobName,
  sha256Hex,
  type PersistedEntry,
  type PersistedManifest,
} from '../src/manifest.ts'
import type { FlushResult, RemoteFilePayload } from '../src/protocol.ts'

class FakeCloudStore {
  availability: CloudState = 'connected'
  accountName: string | null = 'banou'
  locked = false
  offline = false
  files = new Map<string, Uint8Array>()
  changeListeners = new Set<(change: { switched: boolean }) => void>()

  port(): CloudStoragePort {
    return {
      cloudAvailability: async () => this.availability,
      accountInfo: async () => (this.accountName ? { name: this.accountName } : null),
      login: async () => {
        this.accountName = 'banou'
        this.availability = 'connected'
        return true
      },
      logout: async () => {
        this.accountName = null
        this.availability = 'disconnected'
      },
      onAccountChange: async (cb) => {
        this.changeListeners.add(cb)
        return () => {
          this.changeListeners.delete(cb)
        }
      },
      readManifest: async () => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        const bytes = this.files.get('sh/meta.json')
        return bytes ? parseManifestBytes(bytes) : null
      },
      writeManifest: async (manifest) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        this.files.set('sh/meta.json', new TextEncoder().encode(JSON.stringify(manifest)))
      },
      readFile: async (blobKey) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        const data = this.files.get(blobKey)
        return data ? new Uint8Array(data) : null
      },
      writeFile: async (blobKey, data) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        this.files.set(blobKey, new Uint8Array(data))
      },
      removeFile: async (blobKey) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        this.files.delete(blobKey)
      },
      unlock: async () => {
        this.locked = false
        return true
      },
    }
  }
}

class FakeDeviceFs {
  manifest: PersistedManifest = { v: 1, updatedAt: 0, entries: {} }
  blobs = new Map<string, Uint8Array>()
  revision = 0

  async writeFile(path: string, text: string, mode: number, ts: number): Promise<void> {
    const bytes = new TextEncoder().encode(text)
    const hash = await sha256Hex(bytes)
    const pathHash = await opfsBlobName(path)
    this.blobs.set(path, bytes)
    this.manifest.updatedAt = Math.max(this.manifest.updatedAt, ts)
    this.manifest.entries[path] = {
      type: 'file',
      mode,
      size: bytes.byteLength,
      mtimeMs: ts,
      updatedAt: ts,
      sha256: hash,
      blobKey: cloudBlobKeyForPath(path, pathHash),
    }
    this.revision++
  }

  deletePath(path: string, ts: number): void {
    this.blobs.delete(path)
    this.manifest.updatedAt = Math.max(this.manifest.updatedAt, ts)
    this.manifest.entries[path] = { type: 'deleted', deletedAt: ts }
    this.revision++
  }

  bridge() {
    return {
      flush: async (): Promise<FlushResult> => ({
        manifest: structuredClone(this.manifest),
        revision: this.revision,
      }),
      readFile: async (path: string): Promise<Uint8Array> => {
        const b = this.blobs.get(path)
        if (!b) throw new Error(`Missing local file ${path}`)
        return new Uint8Array(b)
      },
      applyRemote: async (merged: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean> => {
        const byPath = new Map(files.map((f) => [f.path, f.data]))
        for (const [path, entry] of Object.entries(merged.entries)) {
          const cur: PersistedEntry | undefined = this.manifest.entries[path]
          if (entriesEqual(entry, cur)) continue
          if (entry.type === 'deleted') {
            this.blobs.delete(path)
            this.manifest.entries[path] = entry
          } else if (entry.type === 'file') {
            const bytes = byPath.get(path) ?? this.blobs.get(path)
            if (!bytes) continue
            this.blobs.set(path, new Uint8Array(bytes))
            this.manifest.entries[path] = entry
          } else {
            this.manifest.entries[path] = entry
          }
        }
        this.manifest.updatedAt = Math.max(this.manifest.updatedAt, merged.updatedAt)
        this.revision++
        return true
      },
    }
  }
}

describe('createCloudSyncController', () => {
  it('syncs SSH keys with 0600 mode and deletes across two devices', async () => {
    const cloud = new FakeCloudStore()
    const deviceA = new FakeDeviceFs()
    const deviceB = new FakeDeviceFs()
    const now = Date.now()

    await deviceA.writeFile('/.ssh/id_ed25519', 'PRIVATE-KEY', 0o600, now)
    const syncA = createCloudSyncController(cloud.port(), deviceA.bridge())
    const syncB = createCloudSyncController(cloud.port(), deviceB.bridge())

    await syncA.start()
    expect(syncA.getState().status).toBe('synced')
    expect(cloud.files.has('sh/files/.ssh/id_ed25519')).toBe(true)

    await syncB.start()
    expect(syncB.getState().status).toBe('synced')
    expect(new TextDecoder().decode(deviceB.blobs.get('/.ssh/id_ed25519'))).toBe('PRIVATE-KEY')
    expect(deviceB.manifest.entries['/.ssh/id_ed25519']).toMatchObject({ mode: 0o600 })

    deviceB.deletePath('/.ssh/id_ed25519', now + 100)
    await syncB.syncNow()
    expect(cloud.files.has('sh/files/.ssh/id_ed25519')).toBe(false)

    await syncA.syncNow()
    expect(deviceA.blobs.has('/.ssh/id_ed25519')).toBe(false)
    expect(deviceA.manifest.entries['/.ssh/id_ed25519']).toEqual({ type: 'deleted', deletedAt: now + 100 })

    syncA.stop()
    syncB.stop()
  })

  it('never overwrites locked remote storage and resumes cleanly on unlock', async () => {
    const cloud = new FakeCloudStore()
    const now = Date.now()
    cloud.files.set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: now,
          entries: {
            '/existing.txt': {
              type: 'file',
              mode: 0o644,
              size: 5,
              mtimeMs: now,
              updatedAt: now,
              sha256: await sha256Hex(new TextEncoder().encode('hello')),
              blobKey: 'sh/files/existing.txt',
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.files.set('sh/files/existing.txt', new TextEncoder().encode('hello'))
    cloud.locked = true

    const device = new FakeDeviceFs()
    await device.writeFile('/local.txt', 'local', 0o644, now + 100)

    const ctrl = createCloudSyncController(cloud.port(), device.bridge())
    await ctrl.start()
    expect(ctrl.getState().status).toBe('locked')
    expect(device.blobs.has('/existing.txt')).toBe(false)
    expect(cloud.files.has('sh/files/local.txt')).toBe(false)

    await ctrl.unlock()
    expect(ctrl.getState().status).toBe('synced')
    expect(new TextDecoder().decode(device.blobs.get('/existing.txt'))).toBe('hello')
    expect(new TextDecoder().decode(cloud.files.get('sh/files/local.txt'))).toBe('local')

    ctrl.stop()
  })

  it('transitions cleanly between offline and local states', async () => {
    const cloud = new FakeCloudStore()
    cloud.offline = true
    const device = new FakeDeviceFs()
    const ctrl = createCloudSyncController(cloud.port(), device.bridge())

    await ctrl.start()
    expect(ctrl.getState().status).toBe('offline')

    cloud.offline = false
    await ctrl.syncNow()
    expect(ctrl.getState().status).toBe('synced')

    await ctrl.logout()
    expect(ctrl.getState().status).toBe('local')
    expect(ctrl.getState().accountName).toBeNull()

    ctrl.stop()
  })

  it('aborts and restarts sync pass when account switches mid-flight', async () => {
    const cloud = new FakeCloudStore()
    const device = new FakeDeviceFs()
    const now = Date.now()
    await device.writeFile('/key', 'secret', 0o600, now)

    let switchedOnce = false
    const basePort = cloud.port()
    const racingPort: CloudStoragePort = {
      ...basePort,
      readManifest: async () => {
        if (!switchedOnce) {
          switchedOnce = true
          for (const cb of cloud.changeListeners) {
            cb({ switched: true })
          }
        }
        return basePort.readManifest()
      },
    }

    const ctrl = createCloudSyncController(racingPort, device.bridge())
    await ctrl.start()
    expect(switchedOnce).toBe(true)
    expect(ctrl.getState().status).toBe('synced')
    expect(cloud.files.has('sh/files/key')).toBe(true)
    ctrl.stop()
  })

  it('skips files over 100 MB without advertising unuploaded entries in sh/meta.json', async () => {
    const cloud = new FakeCloudStore()
    const device = new FakeDeviceFs()
    const now = Date.now()
    await device.writeFile('/small.txt', 'ok', 0o644, now)

    const bigPath = '/huge.bin'
    const bigHash = await opfsBlobName(bigPath)
    device.manifest.entries[bigPath] = {
      type: 'file',
      mode: 0o644,
      size: MAX_CLOUD_OBJECT_BYTES + 1,
      mtimeMs: now,
      updatedAt: now,
      sha256: 'deadbeef',
      blobKey: cloudBlobKeyForPath(bigPath, bigHash),
    }

    const ctrl = createCloudSyncController(cloud.port(), device.bridge())
    await ctrl.start()
    expect(ctrl.getState().status).toBe('synced')
    expect(ctrl.getState().error).toContain('100 MB')
    expect(cloud.files.has('sh/files/small.txt')).toBe(true)
    expect(cloud.files.has('sh/files/huge.bin')).toBe(false)
    const remote = parseManifestBytes(cloud.files.get('sh/meta.json')!)
    expect(remote.entries['/small.txt']).toBeDefined()
    expect(remote.entries['/huge.bin']).toBeUndefined()
    ctrl.stop()
  })
})
