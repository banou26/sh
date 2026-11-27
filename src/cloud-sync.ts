import {
  cloneManifest,
  entriesEqual,
  isManifestValid,
  MAX_CLOUD_OBJECT_BYTES,
  mergeManifests,
  type PersistedManifest,
} from './manifest.ts'
import type { FlushResult, RemoteFilePayload } from './protocol.ts'

export type SyncStatus = 'local' | 'syncing' | 'synced' | 'locked' | 'offline' | 'error'

export interface SyncState {
  status: SyncStatus
  accountName: string | null
  error: string | null
}

export interface CloudAccountInfo {
  name: string
}

export type CloudState = 'connected' | 'disconnected' | 'unknown'

export interface CloudStoragePort {
  cloudAvailability(): Promise<CloudState>
  accountInfo(): Promise<CloudAccountInfo | null>
  login(): Promise<boolean>
  logout(): Promise<void>
  onAccountChange(cb: (change: { switched: boolean }) => void): Promise<() => void>
  readManifest(): Promise<PersistedManifest | null>
  writeManifest(manifest: PersistedManifest): Promise<void>
  readFile(blobKey: string): Promise<Uint8Array | null>
  writeFile(blobKey: string, data: Uint8Array): Promise<void>
  removeFile(blobKey: string): Promise<void>
  unlock(): Promise<boolean>
}

export interface LocalFsBridge {
  flush(): Promise<FlushResult>
  readFile(path: string): Promise<Uint8Array>
  applyRemote(merged: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean>
}

export interface CloudSyncController {
  getState(): SyncState
  onStateChange(cb: (state: SyncState) => void): () => void
  start(): Promise<void>
  stop(): void
  notifyLocalPersisted(): void
  syncNow(): Promise<SyncState>
  login(): Promise<void>
  logout(): Promise<void>
  unlock(): Promise<void>
}

const SYNC_DEBOUNCE_MS = 800
const SYNC_LOCK_NAME = 'sh-cloud-sync'

const fieldString = (err: unknown, key: 'code' | 'name' | 'message'): string => {
  const value = (err as Record<string, unknown> | null)?.[key]
  return typeof value === 'string' ? value : ''
}

export const isLockedError = (err: unknown): boolean => {
  const code = fieldString(err, 'code')
  const name = fieldString(err, 'name')
  const message = fieldString(err, 'message')
  return code === 'FKN_E2E_LOCKED' || name === 'StorageLockedError' || message.startsWith('fkn:e2e-locked')
}

export const isAccountChangedError = (err: unknown): boolean => {
  const code = fieldString(err, 'code')
  const name = fieldString(err, 'name')
  const message = fieldString(err, 'message')
  return (
    code === 'FKN_ACCOUNT_CHANGED' ||
    name === 'StorageAccountChangedError' ||
    message.startsWith('fkn:account-changed')
  )
}

export const isNotConnectedError = (err: unknown): boolean => {
  const message = fieldString(err, 'message')
  return message === 'Not signed in' || message.startsWith('storage: not connected')
}

export const isOfflineError = (err: unknown): boolean => {
  const name = fieldString(err, 'name')
  const message = fieldString(err, 'message')
  return (
    name === 'BrokerUnreachableError' ||
    message === 'storage: api unreachable' ||
    message.includes('no broker connection') ||
    message.toLowerCase().includes('network')
  )
}

export const parseManifestBytes = (bytes: Uint8Array): PersistedManifest => {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
  if (!isManifestValid(parsed)) {
    throw new Error('Invalid remote manifest format')
  }
  return parsed
}

const withSyncLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks && typeof locks.request === 'function') {
    return locks.request(SYNC_LOCK_NAME, fn)
  }
  return fn()
}

export function createCloudSyncController(
  port: CloudStoragePort,
  local: LocalFsBridge,
): CloudSyncController {
  let state: SyncState = { status: 'local', accountName: null, error: null }
  const listeners = new Set<(s: SyncState) => void>()

  let started = false
  let stopped = false
  let accountEpoch = 0
  let dirty = false
  let syncing = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeAccount: (() => void) | null = null
  let inFlightSync: Promise<SyncState> | null = null
  let tabQueue: Promise<unknown> = Promise.resolve()

  const setState = (next: Partial<SyncState>): void => {
    const merged: SyncState = { ...state, ...next }
    if (
      merged.status === state.status &&
      merged.accountName === state.accountName &&
      merged.error === state.error
    ) {
      return
    }
    state = merged
    for (const cb of [...listeners]) {
      try {
        cb(state)
      } catch {}
    }
  }

  const refreshAccountName = async (): Promise<string | null> => {
    const info = await port.accountInfo().catch(() => null)
    const name = info?.name ?? null
    setState({ accountName: name })
    return name
  }

  const runSyncPass = async (): Promise<SyncState> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const startEpoch = accountEpoch
      const ensureSameAccount = (): void => {
        if (accountEpoch !== startEpoch) {
          throw Object.assign(new Error('fkn:account-changed'), { code: 'FKN_ACCOUNT_CHANGED' })
        }
      }

      const availability = await port.cloudAvailability().catch(() => 'unknown' as const)
      if (availability === 'disconnected') {
        setState({ status: 'local', accountName: null, error: null })
        return state
      }
      if (availability === 'unknown') {
        const info = await port.accountInfo().catch(() => null)
        setState({
          status: info ? 'offline' : 'local',
          accountName: info?.name ?? null,
          error: null,
        })
        return state
      }

      await refreshAccountName()
      setState({ status: 'syncing', error: null })

      try {
        ensureSameAccount()
        const { manifest: localManifest } = await local.flush()
        ensureSameAccount()
        const remote = await port.readManifest()
        const remoteManifest: PersistedManifest = remote ?? { v: 1, updatedAt: 0, entries: {} }
        const diff = mergeManifests(localManifest, remoteManifest)

        const downloaded: RemoteFilePayload[] = []
        for (const path of diff.toDownloadBlobs) {
          const entry = diff.merged.entries[path]
          if (!entry || entry.type !== 'file') continue
          ensureSameAccount()
          const bytes = await port.readFile(entry.blobKey)
          if (!bytes) continue
          downloaded.push({ path, data: bytes })
        }

        if (diff.toApplyLocally.length > 0) {
          await local.applyRemote(diff.merged, downloaded)
        }

        const skippedLargePaths: string[] = []
        for (const path of diff.toUpload) {
          const entry = diff.merged.entries[path]
          if (!entry || entry.type !== 'file') continue
          if (entry.size > MAX_CLOUD_OBJECT_BYTES) {
            skippedLargePaths.push(path)
            continue
          }
          const bytes = await local.readFile(path)
          if (bytes.byteLength > MAX_CLOUD_OBJECT_BYTES) {
            skippedLargePaths.push(path)
            continue
          }
          ensureSameAccount()
          await port.writeFile(entry.blobKey, bytes)
        }

        for (const oldKey of diff.toDeleteRemoteBlobs) {
          ensureSameAccount()
          await port.removeFile(oldKey).catch(() => {})
        }

        if (diff.remoteDirty) {
          let manifestForRemote = diff.merged
          let shouldWriteRemote = true
          if (skippedLargePaths.length > 0) {
            manifestForRemote = cloneManifest(diff.merged)
            for (const p of skippedLargePaths) {
              const prevRemote = remoteManifest.entries[p]
              if (prevRemote) manifestForRemote.entries[p] = { ...prevRemote }
              else delete manifestForRemote.entries[p]
            }
            const keys = new Set([
              ...Object.keys(manifestForRemote.entries),
              ...Object.keys(remoteManifest.entries),
            ])
            shouldWriteRemote = [...keys].some(
              (k) => !entriesEqual(manifestForRemote.entries[k], remoteManifest.entries[k]),
            )
          }
          if (shouldWriteRemote) {
            ensureSameAccount()
            await port.writeManifest(manifestForRemote)
          }
        }

        const warning =
          skippedLargePaths.length > 0
            ? `Skipped ${skippedLargePaths.length} file(s) over 100 MB cloud limit`
            : null
        setState({ status: 'synced', error: warning })
        return state
      } catch (err) {
        if (isAccountChangedError(err)) {
          await refreshAccountName()
          continue
        }
        if (isLockedError(err)) {
          setState({ status: 'locked', error: null })
          return state
        }
        if (isNotConnectedError(err)) {
          setState({ status: 'local', accountName: null, error: null })
          return state
        }
        if (isOfflineError(err)) {
          setState({ status: 'offline', error: null })
          return state
        }
        setState({ status: 'error', error: err instanceof Error ? err.message : String(err) })
        return state
      }
    }
    return state
  }

  const syncNow = (): Promise<SyncState> => {
    if (stopped) return Promise.resolve(state)
    if (inFlightSync) {
      dirty = true
      return inFlightSync
    }

    const execute = async (): Promise<SyncState> => {
      syncing = true
      try {
        do {
          dirty = false
          await withSyncLock(runSyncPass)
        } while (dirty && !stopped)
        return state
      } finally {
        syncing = false
        inFlightSync = null
      }
    }

    inFlightSync = tabQueue.then(execute, execute)
    tabQueue = inFlightSync.then(
      () => undefined,
      () => undefined,
    )
    return inFlightSync
  }

  const scheduleSync = (): void => {
    if (stopped) return
    dirty = true
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void syncNow()
    }, SYNC_DEBOUNCE_MS)
  }

  const onOnline = (): void => {
    void syncNow()
  }

  return {
    getState: () => state,
    onStateChange: (cb) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    async start(): Promise<void> {
      if (started || stopped) return
      started = true
      if (typeof window !== 'undefined') {
        window.addEventListener('online', onOnline)
      }
      // Do not block startup on broker reachability; subscribe in background.
      void port
        .onAccountChange((change) => {
          if (change.switched) accountEpoch++
          void refreshAccountName().then(() => syncNow())
        })
        .then((unsub) => {
          if (stopped) unsub()
          else unsubscribeAccount = unsub
        })
        .catch(() => {})
      await syncNow()
    },
    stop(): void {
      stopped = true
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline)
      }
      unsubscribeAccount?.()
      unsubscribeAccount = null
    },
    notifyLocalPersisted(): void {
      if (syncing) {
        dirty = true
        return
      }
      scheduleSync()
    },
    syncNow,
    async login(): Promise<void> {
      const ok = await port.login().catch(() => false)
      if (!ok) return
      accountEpoch++
      await refreshAccountName()
      await syncNow()
    },
    async logout(): Promise<void> {
      await port.logout().catch(() => {})
      accountEpoch++
      setState({ status: 'local', accountName: null, error: null })
    },
    async unlock(): Promise<void> {
      const ok = await port.unlock().catch(() => false)
      if (!ok) return
      await syncNow()
    },
  }
}
