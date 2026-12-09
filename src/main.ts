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

const terminalWrapEl = document.getElementById('terminal-wrap') as HTMLElement
const terminalEl = document.getElementById('terminal') as HTMLDivElement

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
const decoder = new TextDecoder()

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const joinMemPath = (dir: string, name: string): string => {
  const cleanDir = dir === '/' ? '' : dir.replace(/\/+$/, '')
  return `${cleanDir}/${name}`
}

const toGuestPath = (memPath: string): string =>
  memPath === '/' ? MOUNT_ROOT : `${MOUNT_ROOT}${memPath.startsWith('/') ? memPath : `/${memPath}`}`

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

async function uploadFiles(files: FileList | File[], targetDir = '/'): Promise<string[]> {
  const uploaded: string[] = []
  for (const file of Array.from(files)) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const dest = joinMemPath(targetDir, file.name)
    await callRpc({ method: 'fs:write', path: dest, data: bytes }, [bytes.buffer])
    uploaded.push(toGuestPath(dest))
  }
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
    term.write(`\r\n[sh] error: ${message}\r\n`)
    readyReject(new Error(message))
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
        term.write(`\r\n[sh] error: ${msg.message}\r\n`)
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
        shellExited = true
        term.write(`\r\n[sh] shell exited (${msg.summary}); press Enter to restart\r\n`)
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

terminalWrapEl.addEventListener('dragover', (ev) => {
  ev.preventDefault()
  terminalWrapEl.classList.add('drag-over')
})

terminalWrapEl.addEventListener('dragleave', (ev) => {
  if (!ev.relatedTarget || !terminalWrapEl.contains(ev.relatedTarget as Node)) {
    terminalWrapEl.classList.remove('drag-over')
  }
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
      reset: () => Promise<void>
      getTerminalSize: () => { cols: number; rows: number }
      listFiles: (path?: string) => Promise<FsEntryInfo[]>
      writeHostFile: (path: string, content: Uint8Array | string, mode?: number) => Promise<boolean>
      readHostFile: (path: string) => Promise<Uint8Array>
      chmodHostFile: (path: string, mode: number) => Promise<boolean>
      flushFs: () => Promise<FlushResult>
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
}

void startSession().then(() => {
  term.focus()
})
