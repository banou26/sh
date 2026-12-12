import {
  cloneManifest,
  createOpaqueId,
  entriesEqual,
  isManifestValid,
  MAX_CLOUD_OBJECT_BYTES,
  mergeManifests,
  sha256Hex,
  type PersistedManifest,
} from './manifest.ts'
import type { FlushResult, RemoteFilePayload } from './protocol.ts'

export type SyncStatus = 'local' | 'syncing' | 'synced' | 'locked' | 'offline' | 'error'

export type AuthState = 'unknown' | 'signed-in' | 'signed-out'

export interface SyncState {
  status: SyncStatus
  authState: AuthState
  accountName: string | null
  error: string | null
}

export interface CloudAccountInfo {
  name: string
}

export type CloudState = 'connected' | 'disconnected' | 'unknown'

export interface RemoteManifest {
  manifest: PersistedManifest | null
  /** The version read, to hand back to `writeManifest` as is: null when there was no manifest. */
  stamp: string | null
}

export interface CloudStoragePort {
  cloudAvailability(): Promise<CloudState>
  accountInfo(): Promise<CloudAccountInfo | null>
  login(): Promise<boolean>
  logout(): Promise<void>
  onAccountChange(cb: (change: { switched: boolean }) => void): Promise<() => void>
  readManifest(): Promise<RemoteManifest>
  /** Lands only over the version `stamp` names (null: only while there is none), else rejects with a conflict. */
  writeManifest(manifest: PersistedManifest, stamp: string | null): Promise<void>
  readFile(blobKey: string): Promise<Uint8Array | null>
  writeFile(blobKey: string, data: Uint8Array): Promise<void>
  /** Every blob object in the account, each with its stamp. */
  listBlobs(): Promise<Array<{ blobKey: string; stamp: string }>>
  /** Removes the blob only while its stamp is still `stamp`, else rejects. */
  removeFile(blobKey: string, stamp: string): Promise<void>
  unlock(): Promise<boolean>
}

export interface LocalFsBridge {
  flush(): Promise<FlushResult>
  readFile(path: string): Promise<Uint8Array>
  applyRemote(merged: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean>
  replaceRemote(manifest: PersistedManifest, files: RemoteFilePayload[]): Promise<boolean>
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
const POLL_INTERVAL_MS = 60_000
const SYNC_LOCK_NAME = 'sh-cloud-sync'
const MANIFEST_CONFLICT_RETRIES = 5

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
    message.startsWith('fkn:account-changed') ||
    message === 'storage: the signed-in account changed'
  )
}

export const isConflictError = (err: unknown): boolean =>
  fieldString(err, 'code') === 'FKN_STORAGE_CONFLICT' || fieldString(err, 'message') === 'Concurrent update, retry'

export const isNotConnectedError = (err: unknown): boolean => {
  const code = fieldString(err, 'code')
  const name = fieldString(err, 'name')
  const message = fieldString(err, 'message')
  return (
    code === 'FKN_ACCOUNT_PIN_UNSUPPORTED' ||
    name === 'StorageAccountPinUnsupportedError' ||
    message === 'Not signed in' ||
    message === 'storage: storing needs an account' ||
    message.startsWith('storage: not connected') ||
    message.startsWith('fkn:account-pin-unsupported')
  )
}

export const isOfflineError = (err: unknown): boolean => {
  const code = fieldString(err, 'code')
  const name = fieldString(err, 'name')
  const message = fieldString(err, 'message')
  return (
    code === 'FKN_API_UNREACHABLE' ||
    name === 'BrokerUnreachableError' ||
    message === 'storage: api unreachable' ||
    message === 'fs: cloud unreachable' ||
    message === 'storage: storage is unavailable' ||
    message.includes('no broker connection') ||
    message === 'Failed to fetch' ||
    message === 'Load failed' ||
    message === 'NetworkError when attempting to fetch resource.'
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

const manifestsHaveSameEntries = (a: PersistedManifest, b: PersistedManifest): boolean => {
  const keys = new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])
  for (const key of keys) {
    if (!entriesEqual(a.entries[key], b.entries[key])) return false
  }
  return true
}

// A missing or foreign remote workspace without an observed switch is a concurrent first sync or deleted account data,
// so the local files merge into it rather than being replaced by it.
const shouldReplaceWorkspace = (
  localManifest: PersistedManifest,
  remote: PersistedManifest | null,
  accountSwitched: boolean,
): boolean =>
  accountSwitched &&
  localManifest.workspaceId !== undefined &&
  remote?.workspaceId !== localManifest.workspaceId

const formatSyncWarning = (
  oversizedCount: number,
  uploadSkippedCount: number,
  driftedCount: number,
  corruptedCount: number,
): string | null => {
  const parts: string[] = []
  const otherSkipped = uploadSkippedCount - oversizedCount - driftedCount
  if (oversizedCount > 0) {
    parts.push(`Skipped ${oversizedCount} file(s) over 100 MB cloud limit`)
  }
  if (driftedCount > 0) {
    parts.push(`Deferred ${driftedCount} modified file(s) during upload`)
  }
  if (otherSkipped > 0) {
    parts.push(`Skipped ${otherSkipped} file(s) during cloud upload`)
  }
  if (corruptedCount > 0) {
    parts.push(`Skipped ${corruptedCount} missing or corrupted remote file(s)`)
  }
  return parts.length > 0 ? parts.join('; ') : null
}

export function createCloudSyncController(
  port: CloudStoragePort,
  local: LocalFsBridge,
): CloudSyncController {
  let state: SyncState = { status: 'local', authState: 'unknown', accountName: null, error: null }
  const listeners = new Set<(s: SyncState) => void>()

  let started = false
  let stopped = false
  let accountEpoch = 0
  let pendingAccountSwitch = false
  let dirty = false
  let syncing = false
  let flushing = false
  let driftRetryPending = false
  // A dismissed unlock card is an answer: only an account change, login() or unlock() raises it again.
  let lockDeclined = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeAccount: (() => void) | null = null
  let inFlightSync: Promise<SyncState> | null = null
  let tabQueue: Promise<unknown> = Promise.resolve()

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const schedulePoll = (): void => {
    clearPollTimer()
    if (!started || stopped || !state.accountName) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!stopped && state.accountName && !syncing) {
        void syncNow()
      }
    }, POLL_INTERVAL_MS)
  }

  const setState = (next: Partial<SyncState>): void => {
    const merged: SyncState = { ...state, ...next }
    if (
      merged.status === state.status &&
      merged.authState === state.authState &&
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
    setState({ accountName: name, ...(name ? { authState: 'signed-in' } : {}) })
    return name
  }

  const downloadVerifiedFiles = async (
    manifest: PersistedManifest,
    paths: Iterable<string>,
    ensureSameAccount: () => void,
  ): Promise<{ downloaded: RemoteFilePayload[]; corruptedPaths: string[] }> => {
    const downloaded: RemoteFilePayload[] = []
    const corruptedPaths: string[] = []
    for (const path of paths) {
      const entry = manifest.entries[path]
      if (!entry || entry.type !== 'file') continue
      ensureSameAccount()
      const bytes = await port.readFile(entry.blobKey)
      if (!bytes || (await sha256Hex(bytes)) !== entry.sha256) {
        corruptedPaths.push(path)
        continue
      }
      downloaded.push({ path, data: bytes })
    }
    return { downloaded, corruptedPaths }
  }

  const runSyncPass = async (): Promise<SyncState> => {
    let conflicts = 0
    for (let attempt = 0; attempt < 2; ) {
      const startEpoch = accountEpoch
      const ensureSameAccount = (): void => {
        if (accountEpoch !== startEpoch) {
          throw Object.assign(new Error('fkn:account-changed'), { code: 'FKN_ACCOUNT_CHANGED' })
        }
      }

      const availability = await port.cloudAvailability().catch(() => 'unknown' as const)
      if (availability === 'disconnected') {
        clearPollTimer()
        setState({ status: 'local', authState: 'signed-out', accountName: null, error: null })
        return state
      }
      if (availability === 'unknown') {
        const info = await port.accountInfo().catch(() => null)
        setState({
          status: info ? 'offline' : 'local',
          authState: info ? 'signed-in' : 'unknown',
          accountName: info?.name ?? null,
          error: null,
        })
        if (info) schedulePoll()
        else clearPollTimer()
        return state
      }

      await refreshAccountName()
      setState({ status: 'syncing', authState: 'signed-in', error: null })

      try {
        ensureSameAccount()
        flushing = true
        const { manifest: localManifest } = await local.flush().finally(() => {
          flushing = false
        })
        ensureSameAccount()
        const { manifest: remote, stamp: remoteStamp } = await port.readManifest()

        if (shouldReplaceWorkspace(localManifest, remote, pendingAccountSwitch)) {
          const targetManifest: PersistedManifest = remote
            ? cloneManifest(remote)
            : { v: 1, updatedAt: Date.now(), workspaceId: createOpaqueId(), entries: {} }
          const remoteMissingWorkspaceId = !remote || !remote.workspaceId
          if (!targetManifest.workspaceId) {
            targetManifest.workspaceId = createOpaqueId()
          }
          if (remoteMissingWorkspaceId) {
            ensureSameAccount()
            await port.writeManifest(targetManifest, remoteStamp)
          }
          const { downloaded, corruptedPaths } = await downloadVerifiedFiles(
            targetManifest,
            Object.keys(targetManifest.entries),
            ensureSameAccount,
          )
          await local.replaceRemote(targetManifest, downloaded)
          pendingAccountSwitch = false
          setState({
            status: 'synced',
            error: formatSyncWarning(0, 0, 0, corruptedPaths.length),
          })
          schedulePoll()
          return state
        }

        const remoteManifest: PersistedManifest = remote ?? { v: 1, updatedAt: 0, entries: {} }
        const diff = mergeManifests(localManifest, remoteManifest)
        const workspaceId = remote?.workspaceId ?? localManifest.workspaceId ?? createOpaqueId()
        diff.merged.workspaceId = workspaceId

        const { downloaded, corruptedPaths } = await downloadVerifiedFiles(
          diff.merged,
          diff.toDownloadBlobs,
          ensureSameAccount,
        )

        const preWriteLocalWorkspaceId = remote?.workspaceId ?? localManifest.workspaceId
        if (diff.toApplyLocally.length > 0) {
          const preWriteMerged = cloneManifest(diff.merged)
          if (preWriteLocalWorkspaceId === undefined) {
            delete preWriteMerged.workspaceId
          } else {
            preWriteMerged.workspaceId = preWriteLocalWorkspaceId
          }
          await local.applyRemote(preWriteMerged, downloaded)
        }

        const skippedPaths: string[] = []
        let oversizedCount = 0
        let driftedCount = 0
        for (const path of diff.toUpload) {
          const entry = diff.merged.entries[path]
          if (!entry || entry.type !== 'file') continue
          if (entry.size > MAX_CLOUD_OBJECT_BYTES) {
            skippedPaths.push(path)
            oversizedCount++
            continue
          }
          try {
            const bytes = await local.readFile(path)
            if (bytes.byteLength > MAX_CLOUD_OBJECT_BYTES) {
              skippedPaths.push(path)
              oversizedCount++
              continue
            }
            const actualSha = await sha256Hex(bytes)
            if (actualSha !== entry.sha256) {
              skippedPaths.push(path)
              driftedCount++
              if (!driftRetryPending) {
                driftRetryPending = true
                dirty = true
              }
              continue
            }
            ensureSameAccount()
            await port.writeFile(entry.blobKey, bytes)
          } catch (err) {
            if (
              isAccountChangedError(err) ||
              isLockedError(err) ||
              isNotConnectedError(err) ||
              isOfflineError(err)
            ) {
              throw err
            }
            skippedPaths.push(path)
          }
        }

        let manifestForRemote = diff.merged
        let shouldWriteRemote =
          diff.remoteDirty || remote === null || manifestForRemote.workspaceId !== remoteManifest.workspaceId
        if (skippedPaths.length > 0) {
          manifestForRemote = cloneManifest(diff.merged)
          for (const p of skippedPaths) {
            const prevRemote = remoteManifest.entries[p]
            if (prevRemote) manifestForRemote.entries[p] = { ...prevRemote }
            else delete manifestForRemote.entries[p]
          }
          shouldWriteRemote =
            remote === null ||
            manifestForRemote.workspaceId !== remoteManifest.workspaceId ||
            !manifestsHaveSameEntries(manifestForRemote, remoteManifest)
        }

        // Blobs are listed before this pass's write and removed only after it, each only over its listed stamp: a blob
        // that any later manifest references was uploaded after that write, which moved its stamp.
        const blobs = shouldWriteRemote ? await port.listBlobs() : []
        if (shouldWriteRemote) {
          ensureSameAccount()
          await port.writeManifest(manifestForRemote, remoteStamp)
        }

        if (preWriteLocalWorkspaceId !== workspaceId || localManifest.workspaceId !== workspaceId) {
          await local.applyRemote(diff.merged, [])
        }

        const retainedBlobKeys = new Set<string>()
        for (const entry of Object.values(manifestForRemote.entries)) {
          if (entry.type === 'file') retainedBlobKeys.add(entry.blobKey)
        }
        for (const { blobKey, stamp } of blobs) {
          if (retainedBlobKeys.has(blobKey)) continue
          ensureSameAccount()
          await port.removeFile(blobKey, stamp).catch(() => {})
        }

        pendingAccountSwitch = false
        setState({
          status: 'synced',
          error: formatSyncWarning(oversizedCount, skippedPaths.length, driftedCount, corruptedPaths.length),
        })
        schedulePoll()
        return state
      } catch (err) {
        if (isAccountChangedError(err)) {
          attempt++
          pendingAccountSwitch = true
          await refreshAccountName()
          continue
        }
        if (isConflictError(err) && conflicts < MANIFEST_CONFLICT_RETRIES) {
          conflicts++
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 100 * 2 ** conflicts))
          continue
        }
        if (isLockedError(err)) {
          lockDeclined = true
          clearPollTimer()
          setState({ status: 'locked', error: null })
          return state
        }
        if (isNotConnectedError(err)) {
          clearPollTimer()
          setState({ status: 'local', authState: 'signed-out', accountName: null, error: null })
          return state
        }
        if (isOfflineError(err)) {
          setState({ status: 'offline', error: null })
          schedulePoll()
          return state
        }
        setState({ status: 'error', error: err instanceof Error ? err.message : String(err) })
        schedulePoll()
        return state
      }
    }

    const info = await port.accountInfo().catch(() => null)
    dirty = false
    setState({
      status: info ? 'error' : 'local',
      authState: info ? 'signed-in' : state.authState,
      accountName: info?.name ?? null,
      error: info ? 'Account changed during sync' : null,
    })
    schedulePoll()
    return state
  }

  const syncNow = (): Promise<SyncState> => {
    if (stopped || lockDeclined) return Promise.resolve(state)
    if (inFlightSync) {
      dirty = true
      return inFlightSync
    }

    const execute = async (): Promise<SyncState> => {
      syncing = true
      driftRetryPending = false
      try {
        do {
          dirty = false
          await withSyncLock(runSyncPass)
        } while (dirty && !stopped && !lockDeclined)
        return state
      } finally {
        driftRetryPending = false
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
          lockDeclined = false
          if (change.switched) {
            accountEpoch++
            pendingAccountSwitch = true
          }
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
      clearPollTimer()
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline)
      }
      unsubscribeAccount?.()
      unsubscribeAccount = null
    },
    notifyLocalPersisted(): void {
      // The worker announces a flush's own persist before answering it, so that change is already in the pass.
      if (!flushing) scheduleSync()
    },
    syncNow,
    async login(): Promise<void> {
      const ok = await port.login().catch(() => false)
      if (!ok) return
      lockDeclined = false
      accountEpoch++
      pendingAccountSwitch = true
      setState({ authState: 'signed-in' })
      await refreshAccountName()
      await syncNow()
    },
    async logout(): Promise<void> {
      await port.logout().catch(() => {})
      accountEpoch++
      pendingAccountSwitch = false
      clearPollTimer()
      setState({ status: 'local', authState: 'signed-out', accountName: null, error: null })
    },
    async unlock(): Promise<void> {
      const ok = await port.unlock().catch(() => false)
      if (!ok) return
      lockDeclined = false
      await syncNow()
    },
  }
}
