import { MemoryFs } from 'unkernel/web'
import { describe, expect, it, vi } from 'vitest'

import {
  createCloudSyncController,
  isAccountChangedError,
  isLockedError,
  isNotConnectedError,
  isOfflineError,
  parseManifestBytes,
  type CloudState,
  type CloudStoragePort,
  type CloudSyncController,
  type LocalFsBridge,
} from '../src/cloud-sync.ts'
import { MAX_CLOUD_OBJECT_BYTES, sha256Hex, type PersistedManifest } from '../src/manifest.ts'
import type { ManifestReadResult, WorkspaceBlobStore } from '../src/opfs-store.ts'
import { createWorkspaceEngine } from '../src/workspace-fs.ts'

class FakeCloudStore {
  availability: CloudState = 'connected'
  accountName: string | null = 'banou'
  locked = false
  offline = false
  filesByAccount = new Map<string, Map<string, Uint8Array>>()
  changeListeners = new Set<(change: { switched: boolean }) => void>()
  #stamps = new WeakMap<Uint8Array, string>()
  #nextStamp = 0

  // Every stored object is a fresh array, so its identity stands for the version the account would stamp.
  stampOf(bytes: Uint8Array | undefined): string | null {
    if (!bytes) return null
    let stamp = this.#stamps.get(bytes)
    if (!stamp) {
      stamp = `stamp-${++this.#nextStamp}`
      this.#stamps.set(bytes, stamp)
    }
    return stamp
  }

  currentFiles(): Map<string, Uint8Array> {
    const key = this.accountName ?? '__none__'
    let m = this.filesByAccount.get(key)
    if (!m) {
      m = new Map<string, Uint8Array>()
      this.filesByAccount.set(key, m)
    }
    return m
  }

  switchAccount(nextName: string): void {
    this.accountName = nextName
    for (const cb of this.changeListeners) {
      cb({ switched: true })
    }
  }

  port(): CloudStoragePort {
    return {
      cloudAvailability: async () => this.availability,
      accountInfo: async () => (this.accountName ? { name: this.accountName } : null),
      login: async () => {
        this.accountName ??= 'banou'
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
        const bytes = this.currentFiles().get('sh/meta.json')
        return { manifest: bytes ? parseManifestBytes(bytes) : null, stamp: this.stampOf(bytes) }
      },
      writeManifest: async (manifest, stamp) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        if (this.stampOf(this.currentFiles().get('sh/meta.json')) !== stamp) {
          throw Object.assign(new Error('Concurrent update, retry'), { code: 'FKN_STORAGE_CONFLICT' })
        }
        this.currentFiles().set('sh/meta.json', new TextEncoder().encode(JSON.stringify(manifest)))
      },
      readFile: async (blobKey) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        const data = this.currentFiles().get(blobKey)
        return data ? new Uint8Array(data) : null
      },
      writeFile: async (blobKey, data) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.locked) throw Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED', name: 'StorageLockedError' })
        this.currentFiles().set(blobKey, new Uint8Array(data))
      },
      listBlobs: async () => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        return [...this.currentFiles()]
          .filter(([key]) => key.startsWith('sh/blobs/'))
          .map(([blobKey, bytes]) => ({ blobKey, stamp: this.stampOf(bytes)! }))
      },
      removeFile: async (blobKey, stamp) => {
        if (this.offline) throw Object.assign(new Error('storage: api unreachable'), { name: 'BrokerUnreachableError' })
        if (this.stampOf(this.currentFiles().get(blobKey)) !== stamp) {
          throw Object.assign(new Error('Concurrent update, retry'), { code: 'FKN_STORAGE_CONFLICT' })
        }
        this.currentFiles().delete(blobKey)
      },
      unlock: async () => {
        this.locked = false
        return true
      },
    }
  }
}

class MemoryBlobStore implements WorkspaceBlobStore {
  slots = new Map<number, PersistedManifest>()
  blobs = new Map<string, Uint8Array>()
  #lock: Promise<unknown> = Promise.resolve()

  async available(): Promise<boolean> {
    return true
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
    const gens = [...this.slots.keys()].sort((a, b) => b - a)
    if (gens.length === 0) return { kind: 'empty' }
    return { kind: 'ok', gen: gens[0], manifest: structuredClone(this.slots.get(gens[0])!) }
  }

  async writeManifest(manifest: PersistedManifest, gen: number): Promise<void> {
    this.slots.set(gen, structuredClone(manifest))
  }

  async readBlob(blobName: string): Promise<Uint8Array | null> {
    const b = this.blobs.get(blobName)
    return b ? new Uint8Array(b) : null
  }

  async writeBlob(blobName: string, data: Uint8Array): Promise<void> {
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

const makeDevice = async () => {
  const memFs = new MemoryFs()
  const store = new MemoryBlobStore()
  const engine = createWorkspaceEngine(memFs, store)
  await engine.hydrate()
  const bridge: LocalFsBridge = {
    flush: () => engine.flush(),
    readFile: async (path: string) => memFs.readFile(path),
    applyRemote: (merged, files) => engine.applyRemote(merged, files),
    replaceRemote: (manifest, files) => engine.replaceRemote(manifest, files),
  }
  return { memFs, store, engine, bridge }
}

describe('error classifiers', () => {
  it('matches real @fkn/lib disconnected, pin-unsupported, locked, and offline errors without false positives', () => {
    expect(isNotConnectedError(new Error('storage: storing needs an account'))).toBe(true)
    expect(
      isNotConnectedError(
        Object.assign(new Error('fkn:account-pin-unsupported: older fkn.app'), {
          code: 'FKN_ACCOUNT_PIN_UNSUPPORTED',
          name: 'StorageAccountPinUnsupportedError',
        }),
      ),
    ).toBe(true)
    expect(isOfflineError(new Error('fs: cloud unreachable'))).toBe(true)
    expect(isOfflineError(new Error('storage: storage is unavailable'))).toBe(true)
    expect(isOfflineError(new Error('network share quota exceeded'))).toBe(false)
    expect(isLockedError(Object.assign(new Error('x'), { code: 'FKN_E2E_LOCKED' }))).toBe(true)
    expect(isAccountChangedError(new Error('storage: the signed-in account changed'))).toBe(true)
  })
})

describe('createCloudSyncController with real WorkspaceEngine', () => {
  it('syncs SSH keys with 0600 mode using opaque random blob keys and propagates deletes', async () => {
    const cloud = new FakeCloudStore()
    const devA = await makeDevice()
    const devB = await makeDevice()

    devA.memFs.mkdirp('/.ssh', { mode: 0o700 })
    devA.memFs.writeFile('/.ssh/id_ed25519', 'PRIVATE-KEY', { mode: 0o600 })
    const keyHash = await sha256Hex(new TextEncoder().encode('PRIVATE-KEY'))

    const syncA = createCloudSyncController(cloud.port(), devA.bridge)
    const syncB = createCloudSyncController(cloud.port(), devB.bridge)

    await syncA.start()
    expect(syncA.getState().status).toBe('synced')

    const uploadedManifest = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    const uploadedKeyEntry = uploadedManifest.entries['/.ssh/id_ed25519']
    expect(uploadedKeyEntry?.type).toBe('file')
    if (uploadedKeyEntry?.type !== 'file') throw new Error('expected file entry')
    const keyBlob = uploadedKeyEntry.blobKey
    expect(keyBlob.startsWith('sh/blobs/')).toBe(true)
    expect(keyBlob).not.toContain('id_ed25519')
    expect(keyBlob).not.toContain(keyHash)
    expect(cloud.currentFiles().has(keyBlob)).toBe(true)

    await syncB.start()
    expect(syncB.getState().status).toBe('synced')
    expect(devB.memFs.readText('/.ssh/id_ed25519')).toBe('PRIVATE-KEY')
    expect(devB.memFs.stat('/.ssh/id_ed25519')?.mode).toBe(0o600)

    devB.memFs.rm('/.ssh/id_ed25519')
    await new Promise((r) => setTimeout(r, 5))
    await syncB.syncNow()
    expect(cloud.currentFiles().has(keyBlob)).toBe(false)

    await syncA.syncNow()
    expect(devA.memFs.exists('/.ssh/id_ed25519')).toBe(false)

    syncA.stop()
    syncB.stop()
    devA.engine.dispose()
    devB.engine.dispose()
  })

  it('never overwrites locked remote storage and resumes cleanly on unlock', async () => {
    const cloud = new FakeCloudStore()
    const now = Date.now()
    const bytes = new TextEncoder().encode('hello')
    const hash = await sha256Hex(bytes)
    const blobKey = 'sh/blobs/remote-existing'
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: now,
          workspaceId: 'ws-locked',
          entries: {
            '/existing.txt': {
              type: 'file',
              mode: 0o644,
              size: 5,
              mtimeMs: now,
              updatedAt: now,
              sha256: hash,
              blobKey,
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.currentFiles().set(blobKey, bytes)
    cloud.locked = true

    const dev = await makeDevice()
    dev.memFs.writeFile('/local.txt', 'local', { mode: 0o644 })

    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
    await ctrl.start()
    expect(ctrl.getState().status).toBe('locked')
    expect(dev.memFs.exists('/existing.txt')).toBe(false)

    await ctrl.unlock()
    expect(ctrl.getState().status).toBe('synced')
    expect(dev.memFs.readText('/existing.txt')).toBe('hello')
    expect(dev.memFs.readText('/local.txt')).toBe('local')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('raises the unlock card again after a dismissal only on an account change or unlock()', async () => {
    const cloud = new FakeCloudStore()
    cloud.locked = true
    const dev = await makeDevice()
    const basePort = cloud.port()
    let cards = 0
    let dismissFirstCard!: () => void
    const firstCardDismissed = new Promise<void>((resolve) => {
      dismissFirstCard = resolve
    })
    const port: CloudStoragePort = {
      ...basePort,
      readManifest: async () => {
        if (!cloud.locked) return basePort.readManifest()
        cards++
        if (cards === 1) await firstCardDismissed
        throw Object.assign(new Error('storage locked: connect the app again to open encrypted data'), {
          code: 'FKN_E2E_LOCKED',
        })
      },
    }
    const ctrl = createCloudSyncController(port, dev.bridge)
    const started = ctrl.start()
    await vi.waitFor(() => expect(cards).toBe(1))
    ctrl.notifyLocalPersisted()
    dismissFirstCard()
    await started
    expect(ctrl.getState().status).toBe('locked')

    ctrl.notifyLocalPersisted()
    await new Promise((r) => setTimeout(r, 900))
    await ctrl.syncNow()
    expect(cards).toBe(1)

    for (const cb of cloud.changeListeners) cb({ switched: false })
    await vi.waitFor(() => expect(cards).toBe(2))
    await ctrl.syncNow()
    expect(cards).toBe(2)

    cloud.locked = false
    await ctrl.unlock()
    expect(ctrl.getState().status).toBe('synced')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('waits for the debounce, not the end of the pass, before syncing again for local changes', async () => {
    const cloud = new FakeCloudStore()
    const memFs = new MemoryFs()
    let ctrl: CloudSyncController | null = null
    const engine = createWorkspaceEngine(memFs, new MemoryBlobStore(), {
      onPersisted: () => ctrl?.notifyLocalPersisted(),
    })
    await engine.hydrate()
    let flushes = 0
    let writeDuringPass = false
    const bridge: LocalFsBridge = {
      flush: () => {
        flushes++
        // A guest still writing: each pass's own flush persists a newer build.log.
        if (flushes <= 15) memFs.writeFile('/build.log', 'line\n'.repeat(flushes))
        return engine.flush()
      },
      readFile: async (path) => memFs.readFile(path),
      applyRemote: (merged, files) => engine.applyRemote(merged, files),
      replaceRemote: (manifest, files) => engine.replaceRemote(manifest, files),
    }
    const basePort = cloud.port()
    const port: CloudStoragePort = {
      ...basePort,
      readManifest: async () => {
        if (writeDuringPass) {
          writeDuringPass = false
          memFs.writeFile('/late.txt', 'late')
          await engine.persistNow()
        }
        return basePort.readManifest()
      },
    }
    ctrl = createCloudSyncController(port, bridge)
    await ctrl.start()
    expect(flushes).toBe(1)

    writeDuringPass = true
    await ctrl.syncNow()
    expect(flushes).toBe(2)
    await vi.waitFor(() => expect(flushes).toBe(3), { timeout: 2000 })
    await vi.waitFor(() => expect(ctrl?.getState().status).toBe('synced'))
    const remote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    expect(remote.entries['/late.txt']?.type).toBe('file')
    await new Promise((r) => setTimeout(r, 900))
    expect(flushes).toBe(3)

    ctrl.stop()
    engine.dispose()
  })

  it('transitions cleanly between offline and local states', async () => {
    const cloud = new FakeCloudStore()
    cloud.offline = true
    const dev = await makeDevice()
    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)

    await ctrl.start()
    expect(ctrl.getState().status).toBe('offline')

    cloud.offline = false
    await ctrl.syncNow()
    expect(ctrl.getState().status).toBe('synced')

    await ctrl.logout()
    expect(ctrl.getState().status).toBe('local')
    expect(ctrl.getState().authState).toBe('signed-out')
    expect(ctrl.getState().accountName).toBeNull()

    cloud.availability = 'unknown'
    cloud.accountName = null
    await ctrl.syncNow()
    expect(ctrl.getState().authState).toBe('unknown')

    cloud.availability = 'disconnected'
    await ctrl.syncNow()
    expect(ctrl.getState().authState).toBe('signed-out')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('aborts stale-epoch writes before landing in old account and isolates cross-account workspaces', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    dev.memFs.writeFile('/secret-a.txt', 'from-alice', { mode: 0o600 })

    // Initial sync binds local workspace to Alice.
    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
    await ctrl.start()
    expect(ctrl.getState().status).toBe('synced')
    const aliceManifest = parseManifestBytes(cloud.filesByAccount.get('banou')!.get('sh/meta.json')!)
    const aliceKey = aliceManifest.entries['/secret-a.txt']
    expect(aliceKey?.type).toBe('file')
    if (aliceKey?.type !== 'file') throw new Error('expected alice file')
    expect(cloud.filesByAccount.get('banou')?.has(aliceKey.blobKey)).toBe(true)

    // Pre-populate Bob's cloud workspace.
    cloud.accountName = 'bob'
    const bobBytes = new TextEncoder().encode('bob-notes')
    const bobHash = await sha256Hex(bobBytes)
    const bobKey = 'sh/blobs/bob-note-1'
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: Date.now() + 100,
          workspaceId: 'ws-bob',
          entries: {
            '/bob.txt': {
              type: 'file',
              mode: 0o644,
              size: bobBytes.byteLength,
              mtimeMs: 100,
              updatedAt: 100,
              sha256: bobHash,
              blobKey: bobKey,
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.currentFiles().set(bobKey, bobBytes)

    // Switch active account back to Alice for a moment, trigger a mid-flight switch to Bob.
    cloud.accountName = 'banou'
    ctrl.stop()
    const writesUnderAliceAfterSwitch: string[] = []
    let switchedOnce = false
    const basePort = cloud.port()
    const racingPort: CloudStoragePort = {
      ...basePort,
      readManifest: async () => {
        if (!switchedOnce) {
          switchedOnce = true
          cloud.switchAccount('bob')
        }
        return basePort.readManifest()
      },
      writeFile: async (k, data) => {
        if (cloud.accountName === 'banou') writesUnderAliceAfterSwitch.push(k)
        return basePort.writeFile(k, data)
      },
      writeManifest: async (m, stamp) => {
        if (cloud.accountName === 'banou') writesUnderAliceAfterSwitch.push('sh/meta.json')
        return basePort.writeManifest(m, stamp)
      },
    }

    dev.memFs.writeFile('/alice-unsynced.txt', 'alice-only', { mode: 0o600 })
    const ctrl2 = createCloudSyncController(racingPort, dev.bridge)
    await ctrl2.start()

    expect(switchedOnce).toBe(true)
    expect(writesUnderAliceAfterSwitch).toEqual([])
    expect(ctrl2.getState().status).toBe('synced')
    expect(ctrl2.getState().accountName).toBe('bob')
    const bobManifest = parseManifestBytes(cloud.filesByAccount.get('bob')!.get('sh/meta.json')!)
    expect(bobManifest.entries['/secret-a.txt']).toBeUndefined()
    expect(bobManifest.entries['/alice-unsynced.txt']).toBeUndefined()
    expect(dev.memFs.exists('/secret-a.txt')).toBe(false)
    expect(dev.memFs.readText('/bob.txt')).toBe('bob-notes')

    ctrl2.stop()
    dev.engine.dispose()
  })

  it('switches cleanly from an existing account to a brand-new empty account and syncs subsequent edits', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    dev.memFs.writeFile('/alice.txt', 'alice-data', { mode: 0o600 })

    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
    await ctrl.start()
    expect(ctrl.getState().status).toBe('synced')

    cloud.switchAccount('charlie')
    await ctrl.syncNow()
    expect(ctrl.getState().status).toBe('synced')
    expect(dev.memFs.exists('/alice.txt')).toBe(false)

    dev.memFs.writeFile('/charlie.txt', 'charlie-data', { mode: 0o644 })
    await new Promise((r) => setTimeout(r, 5))
    await ctrl.syncNow()
    expect(ctrl.getState().status).toBe('synced')
    expect(dev.memFs.readText('/charlie.txt')).toBe('charlie-data')

    const charlieManifest = parseManifestBytes(cloud.filesByAccount.get('charlie')!.get('sh/meta.json')!)
    expect(charlieManifest.entries['/alice.txt']).toBeUndefined()
    expect(charlieManifest.entries['/charlie.txt']?.type).toBe('file')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('does not leave status syncing when repeated account switches exhaust retries', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    const basePort = cloud.port()
    let failCount = 0
    const twoSwitchesPort: CloudStoragePort = {
      ...basePort,
      readManifest: async () => {
        if (failCount < 2) {
          failCount++
          throw Object.assign(new Error('fkn:account-changed'), {
            code: 'FKN_ACCOUNT_CHANGED',
            name: 'StorageAccountChangedError',
          })
        }
        return basePort.readManifest()
      },
    }
    const ctrl = createCloudSyncController(twoSwitchesPort, dev.bridge)
    await ctrl.start()
    expect(failCount).toBe(2)
    expect(ctrl.getState().status).toBe('error')
    expect(ctrl.getState().status).not.toBe('syncing')
    ctrl.stop()
    dev.engine.dispose()
  })

  it('skips corrupted remote downloads without halting other downloads or local uploads (N2)', async () => {
    const cloud = new FakeCloudStore()
    const expectedTamperedHash = await sha256Hex(new TextEncoder().encode('authentic'))
    const goodBytes = new TextEncoder().encode('good-remote-content')
    const goodHash = await sha256Hex(goodBytes)
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: 500,
          workspaceId: 'ws-int',
          entries: {
            '/tampered.txt': {
              type: 'file',
              mode: 0o644,
              size: 9,
              mtimeMs: 500,
              updatedAt: 500,
              sha256: expectedTamperedHash,
              blobKey: 'sh/blobs/tampered-key',
            },
            '/good.txt': {
              type: 'file',
              mode: 0o600,
              size: goodBytes.byteLength,
              mtimeMs: 500,
              updatedAt: 500,
              sha256: goodHash,
              blobKey: 'sh/blobs/good-key',
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.currentFiles().set('sh/blobs/tampered-key', new TextEncoder().encode('corrupted'))
    cloud.currentFiles().set('sh/blobs/good-key', goodBytes)

    const dev = await makeDevice()
    dev.memFs.writeFile('/local-ok.txt', 'from-local', { mode: 0o644 })

    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
    await ctrl.start()
    expect(ctrl.getState().status).toBe('synced')
    expect(ctrl.getState().error).toContain('corrupted remote file')
    expect(dev.memFs.exists('/tampered.txt')).toBe(false)
    expect(dev.memFs.readText('/good.txt')).toBe('good-remote-content')

    const saved = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    expect(saved.entries['/local-ok.txt']?.type).toBe('file')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('refuses uploading mismatched bytes when a file changes between flush and upload, then resyncs cleanly (N1)', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    dev.memFs.writeFile('/live.txt', 'version-1', { mode: 0o644 })

    const baseBridge = dev.bridge
    let tamperedOnce = false
    const uploadedBlobPayloads: Array<{ blobKey: string; text: string }> = []
    const basePort = cloud.port()
    const spyPort: CloudStoragePort = {
      ...basePort,
      writeFile: async (blobKey, data) => {
        uploadedBlobPayloads.push({ blobKey, text: new TextDecoder().decode(data) })
        return basePort.writeFile(blobKey, data)
      },
    }
    const racingBridge: LocalFsBridge = {
      ...baseBridge,
      readFile: async (path: string) => {
        if (!tamperedOnce && path === '/live.txt') {
          tamperedOnce = true
          // Simulate concurrent guest write between flush() and upload readFile().
          await new Promise((r) => setTimeout(r, 5))
          dev.memFs.writeFile('/live.txt', 'version-2', { mode: 0o644 })
        }
        return baseBridge.readFile(path)
      },
    }

    const ctrl = createCloudSyncController(spyPort, racingBridge)
    await ctrl.start()

    expect(tamperedOnce).toBe(true)
    expect(ctrl.getState().status).toBe('synced')
    expect(ctrl.getState().error).toBeNull()
    // Stale 'version-2' must never be stored under version-1's blobKey; final upload has version-2 hash.
    const finalRemote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    const finalEntry = finalRemote.entries['/live.txt']
    expect(finalEntry?.type).toBe('file')
    if (finalEntry?.type !== 'file') throw new Error('expected file entry')
    expect(finalEntry.sha256).toBe(await sha256Hex(new TextEncoder().encode('version-2')))
    expect(uploadedBlobPayloads.filter((u) => u.blobKey === finalEntry.blobKey).map((u) => u.text)).toEqual([
      'version-2',
    ])
    // Ensure only 1 upload happened for /live.txt (version-1's blobKey was never written).
    const liveKeysUploaded = uploadedBlobPayloads.filter((u) => u.text === 'version-2')
    expect(liveKeysUploaded.length).toBe(1)

    ctrl.stop()
    dev.engine.dispose()
  })

  it('skips failing per-file uploads, retains previous remote blobs, and deletes obsolete blobs only after writeManifest', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    const prevBytes = new TextEncoder().encode('v1-content')
    const prevHash = await sha256Hex(prevBytes)
    const prevKey = 'sh/blobs/prev-v1'
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: 100,
          workspaceId: 'ws-skip',
          entries: {
            '/fail.txt': {
              type: 'file',
              mode: 0o644,
              size: prevBytes.byteLength,
              mtimeMs: 100,
              updatedAt: 100,
              sha256: prevHash,
              blobKey: prevKey,
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.currentFiles().set(prevKey, prevBytes)

    await new Promise((r) => setTimeout(r, 10))
    const v2Bytes = new TextEncoder().encode('v2-content-rejected')
    dev.memFs.writeFile('/fail.txt', v2Bytes, { mode: 0o644 })
    dev.memFs.writeFile('/ok.txt', 'ok-content', { mode: 0o644 })
    const flushedBefore = await dev.engine.flush()
    const v2Entry = flushedBefore.manifest.entries['/fail.txt']
    if (v2Entry?.type !== 'file') throw new Error('expected /fail.txt entry')
    const v2Key = v2Entry.blobKey

    const callOrder: string[] = []
    const basePort = cloud.port()
    const faultyPort: CloudStoragePort = {
      ...basePort,
      writeFile: async (blobKey, data) => {
        if (blobKey === v2Key) {
          throw new Error('storage: storage quota exceeded')
        }
        callOrder.push(`writeFile:${blobKey}`)
        return basePort.writeFile(blobKey, data)
      },
      writeManifest: async (m, stamp) => {
        callOrder.push('writeManifest')
        return basePort.writeManifest(m, stamp)
      },
      removeFile: async (blobKey, stamp) => {
        callOrder.push(`removeFile:${blobKey}`)
        return basePort.removeFile(blobKey, stamp)
      },
    }

    const ctrl = createCloudSyncController(faultyPort, dev.bridge)
    await ctrl.start()
    expect(ctrl.getState().status).toBe('synced')
    expect(ctrl.getState().error).toContain('Skipped 1 file(s)')

    const savedRemote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    expect(savedRemote.entries['/ok.txt']).toBeDefined()
    expect(savedRemote.entries['/fail.txt']).toMatchObject({ sha256: prevHash })
    expect(cloud.currentFiles().has(prevKey)).toBe(true)

    const bigPath = '/huge.bin'
    const bigLocal = await makeDevice()
    bigLocal.memFs.writeFile('/small.txt', 'small-v2', { mode: 0o644 })
    const flushed = await bigLocal.bridge.flush()
    flushed.manifest.entries[bigPath] = {
      type: 'file',
      mode: 0o644,
      size: MAX_CLOUD_OBJECT_BYTES + 1,
      mtimeMs: Date.now(),
      updatedAt: Date.now(),
      sha256: 'deadbeef',
      blobKey: 'sh/blobs/huge-1',
    }

    const orderPortCalls: string[] = []
    const bridgeWithHuge: LocalFsBridge = {
      ...bigLocal.bridge,
      flush: async () => flushed,
    }
    const orderedPort: CloudStoragePort = {
      ...basePort,
      writeManifest: async (m, stamp) => {
        orderPortCalls.push('writeManifest')
        return basePort.writeManifest(m, stamp)
      },
      removeFile: async (k, stamp) => {
        orderPortCalls.push(`removeFile:${k}`)
        return basePort.removeFile(k, stamp)
      },
    }
    const ctrl3 = createCloudSyncController(orderedPort, bridgeWithHuge)
    await ctrl3.start()
    expect(ctrl3.getState().error).toContain('100 MB')
    const writeIdx = orderPortCalls.indexOf('writeManifest')
    const firstRmIdx = orderPortCalls.findIndex((c) => c.startsWith('removeFile:'))
    if (firstRmIdx !== -1) {
      expect(writeIdx).toBeLessThan(firstRmIdx)
    }

    ctrl.stop()
    ctrl3.stop()
    dev.engine.dispose()
    bigLocal.engine.dispose()
  })

  it('keeps each account to its own files after a switch made while sh was closed', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    const reopen = async (account: string): Promise<CloudSyncController> => {
      // No account change event reaches a page that loads after the switch.
      cloud.accountName = account
      const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
      await ctrl.start()
      return ctrl
    }
    const remotePaths = (account: string): string[] =>
      Object.keys(parseManifestBytes(cloud.filesByAccount.get(account)!.get('sh/meta.json')!).entries)

    dev.memFs.writeFile('/alice-private.txt', 'alice', { mode: 0o600 })
    const asAlice = await reopen('alice')
    asAlice.stop()
    const asBob = await reopen('bob')
    expect(remotePaths('bob')).not.toContain('/alice-private.txt')
    expect(cloud.filesByAccount.get('bob')!.size).toBe(1)
    dev.memFs.writeFile('/bob.txt', 'bob', { mode: 0o644 })
    await asBob.syncNow()
    asBob.stop()
    const asAliceAgain = await reopen('alice')

    expect(remotePaths('alice')).not.toContain('/bob.txt')
    expect(dev.memFs.exists('/bob.txt')).toBe(false)
    expect(dev.memFs.readText('/alice-private.txt')).toBe('alice')

    asAliceAgain.stop()
    dev.engine.dispose()
  })

  it('merges two first syncs that raced on an empty account instead of wiping one device', async () => {
    // Two devices share no Web Lock.
    vi.stubGlobal('navigator', {})
    try {
      const cloud = new FakeCloudStore()
      const devX = await makeDevice()
      const devY = await makeDevice()
      devX.memFs.writeFile('/x.txt', 'from x', { mode: 0o644 })
      devY.memFs.writeFile('/y.txt', 'from y', { mode: 0o644 })
      const syncY = createCloudSyncController(cloud.port(), devY.bridge)
      const basePort = cloud.port()
      let yFirstSync: Promise<void> | null = null
      const portX: CloudStoragePort = {
        ...basePort,
        writeFile: async (blobKey, data) => {
          yFirstSync ??= syncY.start()
          await yFirstSync
          return basePort.writeFile(blobKey, data)
        },
      }
      const syncX = createCloudSyncController(portX, devX.bridge)

      await syncX.start()

      expect(syncX.getState().status).toBe('synced')
      expect(devX.memFs.readText('/y.txt')).toBe('from y')
      expect(devX.memFs.readText('/x.txt')).toBe('from x')
      const remote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
      expect(Object.keys(remote.entries).sort()).toEqual(['/hello.txt', '/x.txt', '/y.txt'])
      await syncY.syncNow()
      expect(devY.memFs.readText('/x.txt')).toBe('from x')
      expect(devY.memFs.readText('/y.txt')).toBe('from y')

      syncX.stop()
      syncY.stop()
      devX.engine.dispose()
      devY.engine.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('merges again when another device wrote the manifest after this pass read it', async () => {
    vi.stubGlobal('navigator', {})
    try {
      const cloud = new FakeCloudStore()
      const devX = await makeDevice()
      const devY = await makeDevice()
      devX.memFs.writeFile('/f.txt', 'keep me', { mode: 0o644 })
      const syncX = createCloudSyncController(cloud.port(), devX.bridge)
      await syncX.start()

      const basePort = cloud.port()
      let holdNextWrite = false
      let xPass: Promise<unknown> | null = null
      const portY: CloudStoragePort = {
        ...basePort,
        writeManifest: async (m, stamp) => {
          if (holdNextWrite) {
            holdNextWrite = false
            xPass = syncX.syncNow()
          }
          await xPass
          return basePort.writeManifest(m, stamp)
        },
      }
      const syncY = createCloudSyncController(portY, devY.bridge)
      await syncY.start()
      expect(devY.memFs.readText('/f.txt')).toBe('keep me')

      await new Promise((r) => setTimeout(r, 5))
      devX.memFs.rm('/f.txt')
      await devX.engine.flush()
      await new Promise((r) => setTimeout(r, 5))
      devY.memFs.setattr('/f.txt', { mode: 0o600 })
      await devY.engine.flush()

      // Y read the manifest before X removed /f.txt and its blob, and writes after X.
      holdNextWrite = true
      await syncY.syncNow()
      await syncX.syncNow()
      const devZ = await makeDevice()
      const syncZ = createCloudSyncController(cloud.port(), devZ.bridge)
      await syncZ.start()

      expect(syncY.getState()).toMatchObject({ status: 'synced', error: null })
      expect(devZ.memFs.readText('/f.txt')).toBe('keep me')
      expect(devZ.memFs.stat('/f.txt')?.mode).toBe(0o600)
      expect(devX.memFs.readText('/f.txt')).toBe('keep me')

      for (const ctrl of [syncX, syncY, syncZ]) ctrl.stop()
      for (const dev of [devX, devY, devZ]) dev.engine.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a fresh browser from bringing the seed file back into an existing workspace', async () => {
    const cloud = new FakeCloudStore()
    const notes = new TextEncoder().encode('notes')
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: 500,
          workspaceId: 'ws-old',
          entries: {
            '/notes.txt': {
              type: 'file',
              mode: 0o644,
              size: notes.byteLength,
              mtimeMs: 500,
              updatedAt: 500,
              sha256: await sha256Hex(notes),
              blobKey: 'sh/blobs/notes',
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    cloud.currentFiles().set('sh/blobs/notes', notes)
    const dev = await makeDevice()
    expect(dev.memFs.exists('/hello.txt')).toBe(true)
    let writes = 0
    const basePort = cloud.port()
    const ctrl = createCloudSyncController(
      {
        ...basePort,
        writeManifest: async (m, stamp) => {
          writes++
          return basePort.writeManifest(m, stamp)
        },
      },
      dev.bridge,
    )
    await ctrl.start()
    const second = await makeDevice()
    const secondCtrl = createCloudSyncController(cloud.port(), second.bridge)
    await secondCtrl.start()
    for (let pass = 0; pass < 3; pass++) {
      await ctrl.syncNow()
      await secondCtrl.syncNow()
    }
    const writesBeforeLastPass = writes
    await ctrl.syncNow()

    for (const device of [dev, second]) {
      expect(device.memFs.exists('/hello.txt')).toBe(false)
      expect(device.memFs.readText('/notes.txt')).toBe('notes')
    }
    const remote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    expect(remote.entries['/hello.txt']?.type).not.toBe('file')
    expect(writes).toBe(writesBeforeLastPass)

    ctrl.stop()
    secondCtrl.stop()
    dev.engine.dispose()
    second.engine.dispose()
  })

  it('reports a remote file whose blob is missing', async () => {
    const cloud = new FakeCloudStore()
    const bytes = new TextEncoder().encode('lost')
    cloud.currentFiles().set(
      'sh/meta.json',
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          updatedAt: 500,
          workspaceId: 'ws-missing',
          entries: {
            '/lost.txt': {
              type: 'file',
              mode: 0o644,
              size: bytes.byteLength,
              mtimeMs: 500,
              updatedAt: 500,
              sha256: await sha256Hex(bytes),
              blobKey: 'sh/blobs/gone',
            },
          },
        } satisfies PersistedManifest),
      ),
    )
    const dev = await makeDevice()
    const ctrl = createCloudSyncController(cloud.port(), dev.bridge)
    await ctrl.start()

    expect(ctrl.getState().status).toBe('synced')
    expect(ctrl.getState().error).toBe('Skipped 1 missing or corrupted remote file(s)')

    ctrl.stop()
    dev.engine.dispose()
  })

  it('removes the blobs that interrupted passes uploaded once a later pass writes the manifest', async () => {
    const cloud = new FakeCloudStore()
    const dev = await makeDevice()
    const basePort = cloud.port()
    let offline = false
    const port: CloudStoragePort = {
      ...basePort,
      writeManifest: async (m, stamp) => {
        if (offline) throw new Error('storage: api unreachable')
        return basePort.writeManifest(m, stamp)
      },
    }
    const ctrl = createCloudSyncController(port, dev.bridge)
    await ctrl.start()

    offline = true
    for (let edit = 1; edit <= 3; edit++) {
      dev.memFs.writeFile('/app.db', `edit ${edit}`, { mode: 0o644 })
      await ctrl.syncNow()
      expect(ctrl.getState().status).toBe('offline')
    }
    offline = false
    dev.memFs.writeFile('/app.db', 'final', { mode: 0o644 })
    await ctrl.syncNow()

    expect(ctrl.getState().status).toBe('synced')
    const remote = parseManifestBytes(cloud.currentFiles().get('sh/meta.json')!)
    const referenced = Object.values(remote.entries).flatMap((e) => (e.type === 'file' ? [e.blobKey] : []))
    const stored = [...cloud.currentFiles().keys()].filter((key) => key.startsWith('sh/blobs/'))
    expect(stored.sort()).toEqual(referenced.sort())

    ctrl.stop()
    dev.engine.dispose()
  })

  it('keeps a blob that another device uploaded again after this pass listed it for removal', async () => {
    vi.stubGlobal('navigator', {})
    try {
      const cloud = new FakeCloudStore()
      const devX = await makeDevice()
      const devY = await makeDevice()
      devX.memFs.writeFile('/f.txt', 'keep me', { mode: 0o644 })
      const syncX = createCloudSyncController(cloud.port(), devX.bridge)
      await syncX.start()
      const syncY = createCloudSyncController(cloud.port(), devY.bridge)
      await syncY.start()

      devX.memFs.rm('/f.txt')
      await devX.engine.flush()
      await new Promise((r) => setTimeout(r, 5))
      devY.memFs.setattr('/f.txt', { mode: 0o600 })
      await devY.engine.flush()

      // Y merges its newer chmod over X's delete and uploads the blob again while X is between its write and removal.
      const basePort = cloud.port()
      let yPass: Promise<unknown> | null = null
      const portX: CloudStoragePort = {
        ...basePort,
        removeFile: async (blobKey, stamp) => {
          yPass ??= syncY.syncNow()
          await yPass
          return basePort.removeFile(blobKey, stamp)
        },
      }
      syncX.stop()
      const syncX2 = createCloudSyncController(portX, devX.bridge)
      await syncX2.start()
      await syncX2.syncNow()
      const devZ = await makeDevice()
      const syncZ = createCloudSyncController(cloud.port(), devZ.bridge)
      await syncZ.start()

      expect(yPass).not.toBeNull()
      expect(devZ.memFs.readText('/f.txt')).toBe('keep me')
      expect(devX.memFs.readText('/f.txt')).toBe('keep me')

      for (const ctrl of [syncX2, syncY, syncZ]) ctrl.stop()
      for (const dev of [devX, devY, devZ]) dev.engine.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps an edit and a delete made over a version from a clock an hour ahead', async () => {
    const cloud = new FakeCloudStore()
    const devX = await makeDevice()
    const devY = await makeDevice()
    const realNow = Date.now
    const hourAhead = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 3_600_000)
    devX.memFs.writeFile('/doc.txt', 'v1 from x', { mode: 0o644 })
    devX.memFs.writeFile('/gone.txt', 'v1 from x', { mode: 0o644 })
    const syncX = createCloudSyncController(cloud.port(), devX.bridge)
    await syncX.start()
    hourAhead.mockRestore()

    const syncY = createCloudSyncController(cloud.port(), devY.bridge)
    await syncY.start()
    devY.memFs.writeFile('/doc.txt', 'v2 from y', { mode: 0o644 })
    devY.memFs.rm('/gone.txt')
    await syncY.syncNow()
    await syncX.syncNow()

    for (const dev of [devX, devY]) {
      expect(dev.memFs.readText('/doc.txt')).toBe('v2 from y')
      expect(dev.memFs.exists('/gone.txt')).toBe(false)
    }

    syncX.stop()
    syncY.stop()
    devX.engine.dispose()
    devY.engine.dispose()
  })

  it('stops retrying a manifest write that keeps conflicting', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const cloud = new FakeCloudStore()
      const dev = await makeDevice()
      let writes = 0
      const port: CloudStoragePort = {
        ...cloud.port(),
        writeManifest: async () => {
          writes++
          // A broken bound still ends: the 11th write fails another way.
          if (writes > 10) throw new Error('too many writes')
          throw Object.assign(new Error('Concurrent update, retry'), { code: 'FKN_STORAGE_CONFLICT' })
        },
      }
      const ctrl = createCloudSyncController(port, dev.bridge)
      await ctrl.start()

      expect(writes).toBe(6)
      expect(ctrl.getState().status).toBe('error')

      ctrl.stop()
      dev.engine.dispose()
    } finally {
      random.mockRestore()
    }
  })
})
