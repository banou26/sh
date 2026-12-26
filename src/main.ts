import './node-shims.ts'
import './style.css'

import { relayWorker } from '@fkn/lib'
import { apiWithin } from '@fkn/lib/api'
import { FitAddon, init as initGhostty, Terminal } from 'ghostty-web'
import type { SupportReport } from 'unkernel/web'

import { createFknCloudPort } from './cloud-fkn.ts'
import { createCloudSyncController, type SyncState } from './cloud-sync.ts'
import {
  createFsaaHandleFs,
  createFsaaRpcServer,
  type FsaaDirectoryHandle,
  type FsaaRpcServer,
} from './fsaa-fs.ts'
import { formatShellExitMessage, patchTerminalRenderer, TERMINAL_FONT_FAMILY } from './terminal-theme.ts'
import type {
  BootTimings,
  ExecStringResult,
  FlushResult,
  FsEntryInfo,
  IpTunnelStatus,
  MainToWorker,
  RpcRequestPayload,
  StringExecOptions,
  WorkerToMain,
} from './protocol.ts'

const MOUNT_ROOT = '/home/user/files'
// A dropped file stays in worker memory, and persisting it makes two more full copies for a while.
const MAX_DROP_MIB = 128

export interface RecordedDownload {
  filename: string
  size: number
  mimeType: string
  /** The first 64 bytes: the page keeps no full copy of a download. */
  head: Uint8Array
}

type DroppedEntryItem = { kind: 'dir'; relPath: string } | { kind: 'file'; relPath: string; file: File }

interface DroppedEntries {
  items: DroppedEntryItem[]
  skipped: string[]
}

type DirectoryPickerFn = (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FsaaDirectoryHandle>

const terminalWrapEl = document.getElementById('terminal-wrap') as HTMLElement
const terminalEl = document.getElementById('terminal') as HTMLDivElement
const dropOverlayEl = document.getElementById('drop-overlay') as HTMLDivElement
const actionPromptEl = document.getElementById('action-prompt') as HTMLDivElement
const actionTitleEl = document.getElementById('action-prompt-title') as HTMLDivElement
const actionDetailEl = document.getElementById('action-prompt-detail') as HTMLDivElement
const actionConfirmBtn = document.getElementById('action-prompt-confirm') as HTMLButtonElement
const actionCancelBtn = document.getElementById('action-prompt-cancel') as HTMLButtonElement
const toastEl = document.getElementById('toast') as HTMLDivElement

let worker: Worker | null = null
let workerAbort: AbortController | null = null
let nextRpcId = 1
const pendingRpc = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()

let readyResolve!: (timings: BootTimings) => void
let readyReject!: (err: Error) => void
let readyPromise = new Promise<BootTimings>((res, rej) => {
  readyResolve = res
  readyReject = rej
})
let lastTimings: BootTimings | null = null
let lastSupport: SupportReport | null = null
let ptyTranscript = ''
let shellExited = false
let dragDepth = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let lastDownload: RecordedDownload | null = null

let nextFsaaMountId = 1
const fsaaServers = new Map<number, FsaaRpcServer>()
let activePromptCancel: { mountPath: string; cancel: () => void } | null = null

const decoder = new TextDecoder()

const joinMemPath = (dir: string, name: string): string => {
  const cleanDir = dir === '/' ? '' : dir.replace(/\/+$/, '')
  return `${cleanDir}/${name}`
}

const isSafeSegment = (seg: string): boolean =>
  seg.length > 0 && seg !== '.' && seg !== '..' && !seg.includes('\0') && !seg.includes('/') && !seg.includes('\\')

function showToast(message: string, opts: { error?: boolean; persistMs?: number } = {}): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  toastEl.textContent = message
  toastEl.classList.toggle('is-error', Boolean(opts.error))
  toastEl.hidden = false
  if (opts.persistMs === undefined || opts.persistMs > 0) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true
      toastTimer = null
    }, opts.persistMs ?? 3500)
  }
}

function sendWorker(msg: MainToWorker, transfer: Transferable[] = []): void {
  if (!worker) throw new Error('Worker not started')
  worker.postMessage(msg, transfer)
}

function callRpc<T>(msg: RpcRequestPayload, transfer: Transferable[] = []): Promise<T> {
  const id = nextRpcId++
  return new Promise<T>((resolve, reject) => {
    pendingRpc.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
    })
    sendWorker({ ...msg, type: 'rpc', id } as MainToWorker, transfer)
  })
}

const syncController = createCloudSyncController(createFknCloudPort(), {
  flush: async () => {
    await readyPromise
    return callRpc<FlushResult>({ method: 'fs:flush' })
  },
  readFile: async (path: string) => {
    await readyPromise
    return callRpc<Uint8Array>({ method: 'fs:read', path })
  },
  applyRemote: async (merged, files) => {
    await readyPromise
    const copied = files.map((f) => ({ path: f.path, data: new Uint8Array(f.data) }))
    const transfers = copied.map((f) => f.data.buffer)
    return callRpc<boolean>({ method: 'fs:applyRemote', merged, files: copied }, transfers)
  },
  replaceRemote: async (manifest, files) => {
    await readyPromise
    const copied = files.map((f) => ({ path: f.path, data: new Uint8Array(f.data) }))
    const transfers = copied.map((f) => f.data.buffer)
    return callRpc<boolean>({ method: 'fs:replaceRemote', manifest, files: copied }, transfers)
  },
})

let lastAuthState = syncController.getState().authState
syncController.onStateChange((sync) => {
  if (sync.authState === 'unknown' || sync.authState === lastAuthState) return
  const prevAuthState = lastAuthState
  lastAuthState = sync.authState
  if (!worker) return
  if (sync.authState === 'signed-in') {
    sendWorker({ type: 'net:account-changed', signedIn: true })
  } else if (prevAuthState === 'signed-in') {
    sendWorker({ type: 'net:account-changed', signedIn: false })
  }
})

function readEntryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject)
  })
}

function readAllDirEntries(dirEntry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const reader = dirEntry.createReader()
    const out: FileSystemEntry[] = []
    const step = (): void => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(out)
            return
          }
          out.push(...batch)
          step()
        },
        reject,
      )
    }
    step()
  })
}

async function walkFsEntry(entry: FileSystemEntry, prefix: string, drop: DroppedEntries): Promise<void> {
  if (!isSafeSegment(entry.name)) return
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
  try {
    if (entry.isFile) {
      drop.items.push({ kind: 'file', relPath, file: await readEntryFile(entry as FileSystemFileEntry) })
    } else if (entry.isDirectory) {
      const children = await readAllDirEntries(entry as FileSystemDirectoryEntry)
      drop.items.push({ kind: 'dir', relPath })
      for (const child of children) {
        await walkFsEntry(child, relPath, drop)
      }
    }
  } catch {
    drop.skipped.push(relPath)
  }
}

async function collectDroppedEntries(dt: DataTransfer): Promise<DroppedEntries> {
  // Capture DataTransfer items/files synchronously before any async read clears them.
  const entries = Array.from(dt.items ?? [])
    .map((item) => item.webkitGetAsEntry?.() ?? null)
    .filter((entry): entry is FileSystemEntry => entry !== null)
  const fallbackFiles = Array.from(dt.files ?? [])

  const drop: DroppedEntries = { items: [], skipped: [] }
  for (const entry of entries) {
    await walkFsEntry(entry, '', drop)
  }
  if (entries.length === 0) {
    for (const file of fallbackFiles) {
      if (!isSafeSegment(file.name)) continue
      drop.items.push({ kind: 'file', relPath: file.name, file })
    }
  }
  return drop
}

async function uploadDroppedItems({ items, skipped }: DroppedEntries): Promise<void> {
  const fileCount = items.filter((item) => item.kind === 'file').length
  const totalOps = items.length
  if (totalOps === 0 && skipped.length === 0) return
  const dropBytes = items.reduce((sum, item) => sum + (item.kind === 'file' ? item.file.size : 0), 0)
  if (dropBytes > MAX_DROP_MIB * 1024 * 1024) {
    showToast(`Upload failed: drop is over ${MAX_DROP_MIB} MiB`, { error: true })
    return
  }

  if (totalOps === 0) {
    showToast(`Uploaded 0 file(s), skipped ${skipped.join(', ')}`, { error: true })
    return
  }

  showToast(`Uploading ${fileCount || totalOps} item(s) to ${MOUNT_ROOT}/...`, { persistMs: 0 })
  try {
    await readyPromise
  } catch (err) {
    showToast(`Upload failed: ${err instanceof Error ? err.message : String(err)}`, { error: true })
    return
  }
  // A restarted VM hydrates its workspace from storage and would drop what is written before that.
  const gen = sessionGen
  let uploadedFiles = 0
  for (const item of items) {
    if (sessionGen !== gen) {
      showToast(`Upload stopped after ${uploadedFiles} file(s): the shell restarted`, { error: true })
      return
    }
    if (skipped.some((path) => item.relPath.startsWith(`${path}/`))) continue
    const target = joinMemPath('/', item.relPath)
    try {
      if (item.kind === 'dir') {
        await callRpc<boolean>({ method: 'fs:mkdir', path: target })
      } else {
        const bytes = new Uint8Array(await item.file.arrayBuffer())
        await callRpc<boolean>({ method: 'fs:write', path: target, data: bytes }, [bytes.buffer])
        uploadedFiles++
        if (fileCount > 1) {
          showToast(`Uploading ${uploadedFiles}/${fileCount} to ${MOUNT_ROOT}/...`, { persistMs: 0 })
        }
      }
    } catch {
      skipped.push(item.relPath)
    }
  }
  if (skipped.length > 0) {
    showToast(`Uploaded ${uploadedFiles} file(s), skipped ${skipped.join(', ')}`, { error: true })
    return
  }
  const label =
    items.length === 1
      ? `${MOUNT_ROOT}/${items[0]!.relPath}`
      : `${uploadedFiles} file(s) to ${MOUNT_ROOT}/`
  showToast(`Uploaded ${label}`)
}

function showUnsupportedMessage(problems: string[]): void {
  terminalWrapEl.replaceChildren()
  const msgEl = document.createElement('div')
  msgEl.className = 'unsupported-msg'
  msgEl.textContent = `Unsupported browser: ${problems.join('; ')}`
  terminalWrapEl.append(msgEl)
}

await initGhostty()

const term = new Terminal({
  fontFamily: TERMINAL_FONT_FAMILY,
  fontSize: 14,
  cursorBlink: true,
  scrollback: 5000,
  theme: {
    background: '#0d1014',
    foreground: '#e6edf3',
    cursor: '#e6edf3',
  },
})

const fitAddon = new FitAddon()
term.loadAddon(fitAddon)
term.open(terminalEl)
patchTerminalRenderer(term)
fitAddon.fit()
fitAddon.observeResize()
term.focus()

term.onData((data) => {
  if (shellExited) {
    if (data.includes('\r') || data.includes('\n')) {
      shellExited = false
      term.reset()
      void startSession().then(() => {
        term.focus()
      })
    }
    return
  }
  if (worker) {
    sendWorker({ type: 'pty:input', data })
  }
})

term.onResize(({ cols, rows }) => {
  if (worker) {
    sendWorker({ type: 'pty:resize', cols, rows })
  }
})

function dismissActionPrompt(): void {
  if (activePromptCancel) {
    const cancel = activePromptCancel.cancel
    activePromptCancel = null
    cancel()
  }
  actionPromptEl.hidden = true
}

function closeAllFsaaMounts(): void {
  const servers = [...fsaaServers.values()]
  fsaaServers.clear()
  for (const server of servers) {
    void server.closeAll().catch(() => {})
  }
}

function triggerBrowserDownload(filename: string, data: Uint8Array<ArrayBuffer>, mimeType: string): void {
  lastDownload = { filename, size: data.byteLength, mimeType, head: data.slice(0, 64) }
  const blob = new Blob([data], { type: mimeType || 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.hidden = true
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  showToast(`Downloaded ${filename} (${data.byteLength} B)`)
}

function promptForDirectoryPicker(
  picker: DirectoryPickerFn,
  mountPath: string,
  readOnly: boolean,
): Promise<FsaaDirectoryHandle> {
  dismissActionPrompt()
  return new Promise<FsaaDirectoryHandle>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      actionConfirmBtn.removeEventListener('click', onConfirm)
      actionCancelBtn.removeEventListener('click', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      if (activePromptCancel?.mountPath === mountPath) {
        activePromptCancel = null
      }
      actionPromptEl.hidden = true
      term.focus()
    }
    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onConfirm = (): void => {
      void picker({ mode: readOnly ? 'read' : 'readwrite' }).then(
        (handle) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(handle)
        },
        (err: unknown) => {
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            finishError(new Error('Folder selection cancelled'))
          } else {
            finishError(err instanceof Error ? err : new Error(String(err)))
          }
        },
      )
    }
    const onCancel = (): void => {
      finishError(new Error('Folder selection cancelled'))
    }
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        onCancel()
      }
    }

    activePromptCancel = {
      mountPath,
      cancel: () => finishError(new Error('Folder selection cancelled')),
    }
    actionTitleEl.textContent = `Mount host folder at ${mountPath}`
    actionDetailEl.textContent = `Click "Choose folder" to grant ${readOnly ? 'read-only' : 'read-write'} File System Access to a real directory on your computer.`
    actionPromptEl.hidden = false
    actionConfirmBtn.addEventListener('click', onConfirm)
    actionCancelBtn.addEventListener('click', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    actionConfirmBtn.focus()
  })
}

async function handleFsaaPick(mountPath: string, readOnly: boolean): Promise<{ mountId: number; folderName: string }> {
  const picker = (window as Window & { showDirectoryPicker?: DirectoryPickerFn }).showDirectoryPicker
  if (typeof picker !== 'function') {
    throw new Error('File System Access API (showDirectoryPicker) is unavailable in this browser')
  }

  let handle: FsaaDirectoryHandle
  try {
    handle = await picker({ mode: readOnly ? 'read' : 'readwrite' })
  } catch (err: unknown) {
    const errName = err && typeof err === 'object' && 'name' in err ? err.name : ''
    if (errName === 'AbortError') {
      throw new Error('Folder selection cancelled')
    }
    if (errName === 'SecurityError') {
      handle = await promptForDirectoryPicker(picker, mountPath, readOnly)
    } else {
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  const mountId = nextFsaaMountId++
  const server = createFsaaRpcServer(
    createFsaaHandleFs(handle, {
      readOnly,
      onSaveError: (err) => showToast(`Save to host folder failed: ${err.message}`, { error: true }),
    }),
  )
  fsaaServers.set(mountId, server)
  term.focus()
  return { mountId, folderName: handle.name }
}

let syncStarted = false
let sessionGen = 0

function failBoot(message: string): void {
  shellExited = true
  term.write(`\r\n[sh] error: ${message}; press Enter to restart\r\n`)
  readyReject(new Error(message))
}

async function startSession(): Promise<void> {
  const myGen = ++sessionGen
  dismissActionPrompt()
  closeAllFsaaMounts()
  dragDepth = 0
  dropOverlayEl.hidden = true

  if (worker && lastTimings) {
    await callRpc({ method: 'fs:flush' }).catch(() => {})
    if (sessionGen !== myGen) return
  }
  if (workerAbort) {
    workerAbort.abort()
    workerAbort = null
  }
  if (worker) {
    worker.terminate()
    worker = null
  }
  for (const { reject } of pendingRpc.values()) {
    reject(new Error('VM reset'))
  }
  pendingRpc.clear()
  ptyTranscript = ''
  lastTimings = null
  shellExited = false
  readyPromise = new Promise<BootTimings>((res, rej) => {
    readyResolve = res
    readyReject = rej
  })

  const w = new Worker(new URL('./vm.worker.ts', import.meta.url), {
    type: 'module',
    name: 'sh-vm',
  })
  worker = w
  const abort = new AbortController()
  workerAbort = abort

  w.addEventListener('error', (ev) => {
    if (worker !== w || sessionGen !== myGen) return
    const message = ev.message || 'Worker failed to load'
    // After boot:ready the shell outlives an uncaught error in the worker, so no restart then.
    if (lastTimings) term.write(`\r\n[sh] error: ${message}\r\n`)
    else failBoot(message)
  })

  w.addEventListener('message', (event: MessageEvent<WorkerToMain>) => {
    if (worker !== w || sessionGen !== myGen) return
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    switch (msg.type) {
      case 'boot:progress':
        break
      case 'boot:unsupported':
        lastSupport = msg.report
        showUnsupportedMessage(msg.problems)
        readyReject(new Error(`Unsupported browser: ${msg.problems.join('; ')}`))
        break
      case 'boot:ready':
        lastSupport = msg.support
        lastTimings = msg.timings
        readyResolve(msg.timings)
        if (!syncStarted) {
          syncStarted = true
          void syncController.start()
        } else {
          void syncController.syncNow()
        }
        break
      case 'pty:first-output':
        if (lastTimings) {
          lastTimings = { ...lastTimings, firstOutputMs: msg.ms }
        }
        break
      case 'boot:error':
        failBoot(msg.message)
        break
      case 'pty:output':
        ptyTranscript += decoder.decode(msg.data, { stream: true })
        if (ptyTranscript.length > 131072) {
          ptyTranscript = ptyTranscript.slice(-65536)
        }
        term.write(msg.data)
        break
      case 'pty:exit':
        shellExited = true
        term.write(`\r\n${formatShellExitMessage(msg.summary)}\r\n`)
        break
      case 'fs:changed':
        break
      case 'fs:persisted':
        syncController.notifyLocalPersisted()
        break
      case 'log':
        console.debug('[sh-vm]', msg.message)
        break
      case 'rpc:result': {
        const entry = pendingRpc.get(msg.id)
        if (!entry) break
        pendingRpc.delete(msg.id)
        if (msg.ok) entry.resolve(msg.result)
        else entry.reject(new Error(msg.error))
        break
      }
      case 'host:download':
        try {
          triggerBrowserDownload(msg.filename, msg.data, msg.mimeType)
          sendWorker({ type: 'host:response', reqId: msg.reqId, ok: true, result: null })
        } catch (err) {
          sendWorker({
            type: 'host:response',
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        break
      case 'host:fsaa-pick':
        void handleFsaaPick(msg.mountPath, msg.readOnly).then(
          (result) => {
            if (worker !== w || sessionGen !== myGen) {
              const orphan = fsaaServers.get(result.mountId)
              if (orphan) {
                fsaaServers.delete(result.mountId)
                void orphan.closeAll().catch(() => {})
              }
              return
            }
            sendWorker({ type: 'host:response', reqId: msg.reqId, ok: true, result })
          },
          (err: unknown) => {
            if (worker !== w || sessionGen !== myGen) return
            sendWorker({
              type: 'host:response',
              reqId: msg.reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          },
        )
        break
      case 'host:fsaa-cancel':
        if (activePromptCancel?.mountPath === msg.mountPath) {
          dismissActionPrompt()
        }
        break
      case 'host:fsaa-release': {
        const server = fsaaServers.get(msg.mountId)
        if (server) {
          fsaaServers.delete(msg.mountId)
          void server.closeAll().catch(() => {})
        }
        break
      }
      case 'host:fsaa-rpc': {
        const server = fsaaServers.get(msg.mountId)
        if (!server) {
          sendWorker({
            type: 'host:response',
            reqId: msg.reqId,
            ok: false,
            code: 'ENODEV',
            error: 'Host folder mount is closed',
          })
          break
        }
        void server.handle(msg.op).then(
          (res) => {
            if (worker !== w || sessionGen !== myGen) return
            if (res.ok) {
              sendWorker(
                { type: 'host:response', reqId: msg.reqId, ok: true, result: res.result },
                res.transfer,
              )
            } else {
              sendWorker({
                type: 'host:response',
                reqId: msg.reqId,
                ok: false,
                code: res.code,
                error: res.error,
              })
            }
          },
          (err: unknown) => {
            if (worker !== w || sessionGen !== myGen) return
            sendWorker({
              type: 'host:response',
              reqId: msg.reqId,
              ok: false,
              code: 'EIO',
              error: err instanceof Error ? err.message : String(err),
            })
          },
        )
        break
      }
    }
  })

  await relayWorker(w, { unregisterSignal: abort.signal })
  if (worker !== w || sessionGen !== myGen) return
  fitAddon.fit()
  sendWorker({ type: 'boot', cols: term.cols, rows: term.rows })
}

terminalWrapEl.addEventListener('pointerdown', (ev) => {
  if (ev.target === terminalWrapEl) {
    term.focus()
  }
})

const hasFileTransfer = (ev: DragEvent): boolean =>
  Array.from(ev.dataTransfer?.types ?? []).includes('Files')

const hideDropOverlay = (): void => {
  dragDepth = 0
  dropOverlayEl.hidden = true
}

window.addEventListener('dragenter', (ev) => {
  if (!hasFileTransfer(ev)) return
  ev.preventDefault()
  dragDepth++
  dropOverlayEl.hidden = false
})

window.addEventListener('dragover', (ev) => {
  if (hasFileTransfer(ev)) {
    ev.preventDefault()
    if (ev.dataTransfer) {
      ev.dataTransfer.dropEffect = 'copy'
    }
    dropOverlayEl.hidden = false
  } else if (ev.target instanceof Node && terminalWrapEl.contains(ev.target)) {
    ev.preventDefault()
  }
})

window.addEventListener('dragleave', (ev) => {
  if (dragDepth === 0) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0 || !ev.relatedTarget || (ev.clientX <= 0 && ev.clientY <= 0)) {
    hideDropOverlay()
  }
})

window.addEventListener('dragend', hideDropOverlay)
window.addEventListener('blur', hideDropOverlay)

window.addEventListener('drop', (ev) => {
  hideDropOverlay()
  if (!ev.dataTransfer) return
  if (hasFileTransfer(ev)) {
    ev.preventDefault()
    void collectDroppedEntries(ev.dataTransfer).then(uploadDroppedItems)
    return
  }
  if (ev.target instanceof Node && terminalWrapEl.contains(ev.target)) {
    ev.preventDefault()
    const text = ev.dataTransfer.getData('text/plain')
    if (text) {
      term.paste(text)
      term.focus()
    }
  }
})

const flushBeforeHide = (): void => {
  if (!worker || !lastTimings) return
  void callRpc({ method: 'fs:flush' }).catch(() => {})
  if (syncController.getState().accountName) {
    void syncController.syncNow()
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flushBeforeHide()
  } else if (document.visibilityState === 'visible') {
    if (syncController.getState().accountName) {
      void syncController.syncNow()
    }
  }
})

window.addEventListener('pagehide', flushBeforeHide)

declare global {
  interface Window {
    __shSpike: {
      waitForReady: () => Promise<BootTimings>
      waitForBroker: () => Promise<boolean>
      waitForNetReady: () => Promise<boolean>
      getNetStatus: () => Promise<IpTunnelStatus>
      getTimings: () => BootTimings | null
      getSupport: () => SupportReport | null
      getSyncState: () => SyncState
      getPtyTranscript: () => string
      clearPtyTranscript: () => void
      writeInput: (data: string) => void
      exec: (cmd: string, args?: string[], opts?: StringExecOptions) => Promise<ExecStringResult>
      reset: () => Promise<void>
      getTerminalSize: () => { cols: number; rows: number }
      listFiles: (path?: string) => Promise<FsEntryInfo[]>
      writeHostFile: (path: string, content: Uint8Array | string, mode?: number) => Promise<boolean>
      readHostFile: (path: string) => Promise<Uint8Array>
      chmodHostFile: (path: string, mode: number) => Promise<boolean>
      flushFs: () => Promise<FlushResult>
      getLastDownload: () => RecordedDownload | null
      clearLastDownload: () => void
    }
  }
}

window.__shSpike = {
  waitForReady: () => readyPromise,
  waitForBroker: () => apiWithin('verify').then(() => true),
  waitForNetReady: () => callRpc<boolean>({ method: 'net:ready' }),
  getNetStatus: () => callRpc<IpTunnelStatus>({ method: 'net:status' }),
  getTimings: () => lastTimings,
  getSupport: () => lastSupport,
  getSyncState: () => syncController.getState(),
  getPtyTranscript: () => ptyTranscript,
  clearPtyTranscript: () => {
    ptyTranscript = ''
  },
  writeInput: (data: string) => {
    sendWorker({ type: 'pty:input', data })
  },
  exec: (cmd: string, args?: string[], opts?: StringExecOptions) =>
    callRpc<ExecStringResult>({ method: 'exec', cmd, args, opts }),
  reset: () => {
    term.reset()
    return startSession()
  },
  getTerminalSize: () => ({ cols: term.cols, rows: term.rows }),
  listFiles: (path = '/') => callRpc<FsEntryInfo[]>({ method: 'fs:list', path }),
  writeHostFile: (path: string, content: Uint8Array | string, mode?: number) => {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
    return callRpc<boolean>({ method: 'fs:write', path, data: bytes, mode }, [bytes.buffer])
  },
  readHostFile: (path: string) => callRpc<Uint8Array>({ method: 'fs:read', path }),
  chmodHostFile: (path: string, mode: number) => callRpc<boolean>({ method: 'fs:chmod', path, mode }),
  flushFs: () => callRpc<FlushResult>({ method: 'fs:flush' }),
  getLastDownload: () => lastDownload,
  clearLastDownload: () => {
    lastDownload = null
  },
}

void startSession().then(() => {
  term.focus()
})
