import './node-shims.ts'
import './style.css'

import { relayWorker } from '@fkn/lib'
import { apiWithin } from '@fkn/lib/api'
import { FitAddon, init as initGhostty, Terminal } from 'ghostty-web'
import type { SupportReport } from 'unkernel/web'

import { createFknCloudPort } from './cloud-fkn.ts'
import { createCloudSyncController, type SyncState } from './cloud-sync.ts'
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

const statusEl = document.getElementById('status') as HTMLSpanElement
const syncStatusEl = document.getElementById('sync-status') as HTMLSpanElement
const unlockBtn = document.getElementById('unlock-btn') as HTMLButtonElement
const accountBtn = document.getElementById('account-btn') as HTMLButtonElement
const toggleSidebarBtn = document.getElementById('toggle-sidebar') as HTMLButtonElement
const resetBtn = document.getElementById('reset-vm') as HTMLButtonElement
const sidebarEl = document.getElementById('sidebar') as HTMLElement
const navUpBtn = document.getElementById('nav-up') as HTMLButtonElement
const currentPathEl = document.getElementById('current-path') as HTMLSpanElement
const newFolderBtn = document.getElementById('new-folder') as HTMLButtonElement
const fileInputEl = document.getElementById('file-input') as HTMLInputElement
const dropzoneEl = document.getElementById('file-dropzone') as HTMLDivElement
const terminalWrapEl = document.getElementById('terminal-wrap') as HTMLElement
const terminalEl = document.getElementById('terminal') as HTMLDivElement

let currentDir = '/'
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
const decoder = new TextDecoder()

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const joinMemPath = (dir: string, name: string): string => {
  const cleanDir = dir === '/' ? '' : dir.replace(/\/+$/, '')
  return `${cleanDir}/${name}`
}

const toGuestPath = (memPath: string): string =>
  memPath === '/' ? MOUNT_ROOT : `${MOUNT_ROOT}${memPath.startsWith('/') ? memPath : `/${memPath}`}`

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`
}

const formatOctalMode = (mode: number): string => (mode & 0o777).toString(8).padStart(3, '0')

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

function renderSyncState(sync: SyncState): void {
  syncStatusEl.dataset.state = sync.status
  syncStatusEl.textContent = sync.status
  syncStatusEl.title = sync.error ?? ''
  unlockBtn.hidden = sync.status !== 'locked'
  if (sync.accountName) {
    accountBtn.textContent = sync.accountName
    accountBtn.title = 'Sign out'
  } else {
    accountBtn.textContent = 'Sign in'
    accountBtn.title = 'Sign in with FKN'
  }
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
  renderSyncState(sync)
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
renderSyncState(syncController.getState())

async function refreshSidebar(): Promise<FsEntryInfo[]> {
  currentPathEl.textContent = toGuestPath(currentDir)
  currentPathEl.title = toGuestPath(currentDir)
  navUpBtn.disabled = currentDir === '/'
  const entries = await callRpc<FsEntryInfo[]>({ method: 'fs:list', path: currentDir })

  dropzoneEl.replaceChildren()
  if (entries.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'file-empty'
    empty.textContent = 'Empty'
    dropzoneEl.append(empty)
    return entries
  }

  for (const entry of entries) {
    const row = document.createElement('div')
    row.className = 'file-row'
    row.dataset.type = entry.type
    row.dataset.path = entry.path
    row.draggable = true

    row.addEventListener('dragstart', (ev) => {
      ev.dataTransfer?.setData('text/plain', `${shellQuote(toGuestPath(entry.path))} `)
    })

    const nameSpan = document.createElement('span')
    nameSpan.className = 'file-name'
    if (entry.type === 'dir') {
      nameSpan.textContent = `${entry.name}/`
    } else if (entry.type === 'symlink') {
      nameSpan.textContent = entry.target ? `${entry.name} -> ${entry.target}` : entry.name
    } else {
      nameSpan.textContent = entry.name
    }
    nameSpan.title = toGuestPath(entry.path)

    const meta = document.createElement('div')
    meta.className = 'file-meta'

    const defaultMode = entry.type === 'dir' ? 0o755 : entry.type === 'symlink' ? 0o777 : 0o644
    if ((entry.mode & 0o777) !== defaultMode) {
      const modeSpan = document.createElement('span')
      modeSpan.className = 'file-mode'
      modeSpan.textContent = formatOctalMode(entry.mode)
      meta.append(modeSpan)
    }

    if (entry.type === 'file') {
      const sizeSpan = document.createElement('span')
      sizeSpan.className = 'file-size'
      sizeSpan.textContent = formatSize(entry.size)
      meta.append(sizeSpan)

      const dlBtn = document.createElement('button')
      dlBtn.type = 'button'
      dlBtn.className = 'icon-btn'
      dlBtn.textContent = 'dl'
      dlBtn.title = 'Download'
      dlBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        void (async () => {
          const bytes = await callRpc<Uint8Array>({ method: 'fs:read', path: entry.path })
          const blob = new Blob([new Uint8Array(bytes)])
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = entry.name
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        })()
      })
      meta.append(dlBtn)
    }

    const rmBtn = document.createElement('button')
    rmBtn.type = 'button'
    rmBtn.className = 'icon-btn danger'
    rmBtn.textContent = 'x'
    rmBtn.title = 'Delete'
    rmBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      void callRpc({ method: 'fs:rm', path: entry.path }).then(() => refreshSidebar())
    })
    meta.append(rmBtn)

    row.addEventListener('click', () => {
      if (entry.type === 'dir') {
        currentDir = entry.path
        void refreshSidebar()
      }
    })

    row.append(nameSpan, meta)
    dropzoneEl.append(row)
  }

  return entries
}

async function uploadFiles(files: FileList | File[], targetDir = currentDir): Promise<string[]> {
  const uploaded: string[] = []
  for (const file of Array.from(files)) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const dest = joinMemPath(targetDir, file.name)
    await callRpc({ method: 'fs:write', path: dest, data: bytes }, [bytes.buffer])
    uploaded.push(toGuestPath(dest))
  }
  await refreshSidebar()
  return uploaded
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
fitAddon.fit()
fitAddon.observeResize()

term.onData((data) => {
  if (worker) {
    sendWorker({ type: 'pty:input', data })
  }
})

term.onResize(({ cols, rows }) => {
  if (worker) {
    sendWorker({ type: 'pty:resize', cols, rows })
  }
})

let syncStarted = false
let sessionGen = 0

async function startSession(): Promise<void> {
  const myGen = ++sessionGen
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
  readyPromise = new Promise<BootTimings>((res, rej) => {
    readyResolve = res
    readyReject = rej
  })

  statusEl.textContent = 'relaying'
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
    statusEl.textContent = `error: ${message}`
    readyReject(new Error(message))
  })

  w.addEventListener('message', (event: MessageEvent<WorkerToMain>) => {
    if (worker !== w || sessionGen !== myGen) return
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    switch (msg.type) {
      case 'boot:progress':
        statusEl.textContent = msg.stage
        break
      case 'boot:unsupported':
        lastSupport = msg.report
        statusEl.textContent = 'unsupported'
        showUnsupportedMessage(msg.problems)
        readyReject(new Error(`Unsupported browser: ${msg.problems.join('; ')}`))
        break
      case 'boot:ready':
        lastSupport = msg.support
        lastTimings = msg.timings
        statusEl.textContent = `ready (${msg.timings.spawnedMs} ms)`
        void refreshSidebar()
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
          statusEl.textContent = `ready (${msg.ms} ms)`
        }
        break
      case 'boot:error':
        statusEl.textContent = `error: ${msg.message}`
        readyReject(new Error(msg.message))
        break
      case 'pty:output':
        ptyTranscript += decoder.decode(msg.data, { stream: true })
        if (ptyTranscript.length > 131072) {
          ptyTranscript = ptyTranscript.slice(-65536)
        }
        term.write(msg.data)
        break
      case 'pty:exit':
        statusEl.textContent = `exited (${msg.summary})`
        break
      case 'fs:changed':
        void refreshSidebar()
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
    }
  })

  await relayWorker(w, { unregisterSignal: abort.signal })
  if (worker !== w || sessionGen !== myGen) return
  statusEl.textContent = 'booting'
  fitAddon.fit()
  sendWorker({ type: 'boot', cols: term.cols, rows: term.rows })
}

accountBtn.addEventListener('click', () => {
  if (syncController.getState().accountName) {
    void syncController.logout()
  } else {
    void syncController.login()
  }
})

unlockBtn.addEventListener('click', () => {
  void syncController.unlock()
})

toggleSidebarBtn.addEventListener('click', () => {
  const collapsed = sidebarEl.classList.toggle('collapsed')
  toggleSidebarBtn.setAttribute('aria-expanded', String(!collapsed))
  requestAnimationFrame(() => fitAddon.fit())
})

resetBtn.addEventListener('click', () => {
  term.reset()
  void startSession()
})

navUpBtn.addEventListener('click', () => {
  if (currentDir === '/') return
  const idx = currentDir.lastIndexOf('/')
  currentDir = idx <= 0 ? '/' : currentDir.slice(0, idx)
  void refreshSidebar()
})

newFolderBtn.addEventListener('click', () => {
  const name = prompt('Folder name:')?.trim()
  if (!name || name.includes('/')) return
  void callRpc({ method: 'fs:mkdir', path: joinMemPath(currentDir, name) }).then(() => refreshSidebar())
})

fileInputEl.addEventListener('change', () => {
  if (fileInputEl.files && fileInputEl.files.length > 0) {
    void uploadFiles(fileInputEl.files).finally(() => {
      fileInputEl.value = ''
    })
  }
})

dropzoneEl.addEventListener('dragover', (ev) => {
  ev.preventDefault()
  dropzoneEl.classList.add('drag-over')
})

dropzoneEl.addEventListener('dragleave', () => {
  dropzoneEl.classList.remove('drag-over')
})

dropzoneEl.addEventListener('drop', (ev) => {
  ev.preventDefault()
  dropzoneEl.classList.remove('drag-over')
  if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
    void uploadFiles(ev.dataTransfer.files)
  }
})

terminalWrapEl.addEventListener('dragover', (ev) => {
  ev.preventDefault()
  terminalWrapEl.classList.add('drag-over')
})

terminalWrapEl.addEventListener('dragleave', () => {
  terminalWrapEl.classList.remove('drag-over')
})

terminalWrapEl.addEventListener('drop', (ev) => {
  ev.preventDefault()
  terminalWrapEl.classList.remove('drag-over')
  if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
    void uploadFiles(ev.dataTransfer.files).then((paths) => {
      if (paths.length > 0) {
        sendWorker({ type: 'pty:input', data: `${paths.map(shellQuote).join(' ')} ` })
        term.focus()
      }
    })
    return
  }
  const text = ev.dataTransfer?.getData('text/plain')
  if (text) {
    sendWorker({ type: 'pty:input', data: text })
    term.focus()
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
      toggleSidebar: () => boolean
      getTerminalSize: () => { cols: number; rows: number }
      listFiles: (path?: string) => Promise<FsEntryInfo[]>
      writeHostFile: (path: string, content: Uint8Array | string, mode?: number) => Promise<boolean>
      readHostFile: (path: string) => Promise<Uint8Array>
      chmodHostFile: (path: string, mode: number) => Promise<boolean>
      flushFs: () => Promise<FlushResult>
      refreshSidebar: () => Promise<FsEntryInfo[]>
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
  toggleSidebar: () => {
    toggleSidebarBtn.click()
    return !sidebarEl.classList.contains('collapsed')
  },
  getTerminalSize: () => ({ cols: term.cols, rows: term.rows }),
  listFiles: (path = currentDir) => callRpc<FsEntryInfo[]>({ method: 'fs:list', path }),
  writeHostFile: (path: string, content: Uint8Array | string, mode?: number) => {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
    return callRpc<boolean>({ method: 'fs:write', path, data: bytes, mode }, [bytes.buffer])
  },
  readHostFile: (path: string) => callRpc<Uint8Array>({ method: 'fs:read', path }),
  chmodHostFile: (path: string, mode: number) => callRpc<boolean>({ method: 'fs:chmod', path, mode }),
  flushFs: () => callRpc<FlushResult>({ method: 'fs:flush' }),
  refreshSidebar: () => refreshSidebar(),
}

void startSession().then(() => {
  term.focus()
})
