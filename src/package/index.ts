import { packages, relayWorker } from '@fkn/lib'
import { init as initGhostty, Terminal } from 'ghostty-web'

import icon from '../../public/sh.svg?raw'
import { createFknCloudPort } from '../cloud-fkn.ts'
import { createCloudSyncController } from '../cloud-sync.ts'
import { validateFolderName } from '../page-folder.ts'
import {
  applyDocumentThemeVars,
  createLiveThemeController,
  formatShellExitMessage,
  patchTerminalRenderer,
  proposeFullWidthDimensions,
  resolveTerminalTheme,
  TERMINAL_FONT_FAMILY,
  type LiveThemeController,
} from '../terminal-theme.ts'
import type { Folder, Host, Look, PageView, Shown } from './agreement.ts'
import { extractPressedKey, hasShellPrompt, isMacPlatform, shouldForwardKey } from './keys.ts'
import type { FlushResult, MainToPackageWorker, PackageRpcPayload, PackageWorkerToMain } from './protocol.ts'

interface ShPackageAssets {
  workerUrl: string
  kernelChunks: string[]
  kernelSize: number
  distroChunks: string[]
  distroSize: number
  busyboxSuidApk: string | null
}

declare const __SH_PACKAGE_ASSETS__: ShPackageAssets

const LAUNCHER_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --text: #14161a;
  --muted: #57606a;
  --accent: #1a66e6;
  --accent-hover: #1557c7;
  --accent-ink: #ffffff;
  --focus: #1a66e6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1014;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #3b82f6;
    --accent-hover: #2563eb;
    --accent-ink: #ffffff;
    --focus: #60a5fa;
  }
}
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
main {
  box-sizing: border-box;
  min-height: 100vh;
  padding: 24px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 12px;
}
main svg {
  width: 72px;
  height: 72px;
}
h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 600;
}
p {
  margin: 0;
  max-width: 36ch;
  font-size: 14px;
  color: var(--muted);
}
nav {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
a {
  display: inline-flex;
  align-items: center;
  height: 36px;
  padding: 0 16px;
  border-radius: 6px;
  background: var(--accent);
  color: var(--accent-ink);
  font-size: 14px;
  font-weight: 500;
  text-decoration: none;
  transition: background 120ms;
}
a:hover {
  background: var(--accent-hover);
}
a:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  a {
    transition: none;
  }
}
`

const PAGE_VIEW_CSS = `
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--sh-bg, #0d1014);
  color: var(--sh-fg, #e6edf3);
}
#sh-root {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: var(--sh-pad, 8px);
  background: var(--sh-bg, #0d1014);
  overflow: hidden;
}
#sh-terminal {
  width: 100%;
  height: 100%;
  overflow: hidden;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
`

const CHUNK_FETCH_CONCURRENCY = 2
const CHUNK_FETCH_TIMEOUT_MS = 15_000
const CHUNK_FETCH_RETRIES = 3
const MIN_RESIZE_PX = 16
const DRAWN_FALLBACK_MS = 4000
const CLOSE_SHUTDOWN_TIMEOUT_MS = 800
const CLOSE_SYNC_TIMEOUT_MS = 600
const LAUNCHER_FALLBACK_MS = 500

const textDecoder = new TextDecoder()

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(undefined)
      }
    }, ms)
    promise.then(
      (value) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(value)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(undefined)
        }
      },
    )
  })
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')
}

async function fetchOneWithRetry(url: string, outerSignal: AbortSignal): Promise<Uint8Array> {
  let lastErr: unknown = new Error(`Failed to fetch ${url}`)
  for (let attempt = 1; attempt <= CHUNK_FETCH_RETRIES; attempt++) {
    if (outerSignal.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
    }
    const reqAbort = new AbortController()
    const onOuterAbort = (): void => reqAbort.abort()
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => reqAbort.abort(), CHUNK_FETCH_TIMEOUT_MS)
    try {
      const res = await fetch(url, { signal: reqAbort.signal })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`)
      }
      return new Uint8Array(await res.arrayBuffer())
    } catch (err) {
      lastErr = err
      if (outerSignal.aborted) throw err
      if (attempt < CHUNK_FETCH_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      }
    } finally {
      clearTimeout(timer)
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

async function fetchChunks(
  relativeUrls: readonly string[],
  expectedTotalBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Array<Uint8Array | undefined> = new Array(relativeUrls.length)
  let nextIdx = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++
      if (idx >= relativeUrls.length) return
      const absUrl = new URL(relativeUrls[idx]!, import.meta.url).href
      parts[idx] = await fetchOneWithRetry(absUrl, signal)
    }
  }

  const runners: Array<Promise<void>> = []
  const count = Math.min(CHUNK_FETCH_CONCURRENCY, relativeUrls.length)
  for (let i = 0; i < count; i++) {
    runners.push(worker())
  }
  await Promise.all(runners)

  let actualTotal = 0
  for (const part of parts) {
    actualTotal += part?.byteLength ?? 0
  }
  if (expectedTotalBytes > 0 && actualTotal !== expectedTotalBytes) {
    throw new Error(`Asset size mismatch: expected ${expectedTotalBytes} bytes, got ${actualTotal}`)
  }

  const combined = new Uint8Array(new ArrayBuffer(actualTotal))
  let offset = 0
  for (const part of parts) {
    if (!part) continue
    combined.set(part, offset)
    offset += part.byteLength
  }
  return combined
}

async function fetchOptionalAsset(
  relativeUrl: string | null,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!relativeUrl) return null
  try {
    const absUrl = new URL(relativeUrl, import.meta.url).href
    const bytes = await fetchOneWithRetry(absUrl, signal)
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
    copy.set(bytes)
    return copy
  } catch (err) {
    if (isAbortError(err)) throw err
    return null
  }
}

function triggerDownload(filename: string, data: Uint8Array<ArrayBuffer>, mimeType: string): void {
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
}

function isOpenableLinkUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw, location.href)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:'
  } catch {
    return false
  }
}

let launcherRendered = false
let mountedByHost = false
let sessionStarted = false
let activeDestroy: (() => Promise<void>) | null = null

function clearDocument(): void {
  document.head.querySelectorAll('style[data-sh]').forEach((el) => el.remove())
  document.body.replaceChildren()
}

function renderLauncher(): void {
  if (launcherRendered || sessionStarted) return
  launcherRendered = true
  document.documentElement.lang = 'en'
  document.title = 'sh'
  const style = document.createElement('style')
  style.dataset.sh = 'launcher'
  style.textContent = LAUNCHER_CSS
  document.head.append(style)
  document.body.innerHTML = `<main>${icon.replace('<svg', '<svg aria-hidden="true"')}<h1>sh</h1><p>In-browser Linux shell with FKN WebVPN networking and synced 9p storage.</p><nav><a href="https://sh.fkn.app/" target="_blank" rel="noopener noreferrer">Open sh.fkn.app</a></nav></main>`
}

function applySizeStyle(root: HTMLElement, size: Look['size']): number {
  const fontSize = size === 'small' ? 12 : 14
  root.style.setProperty('--sh-pad', size === 'small' ? '4px' : '8px')
  return fontSize
}

function createSession(
  initialLook: Look,
  host: Host,
  folderOpt?: { name: string; changed: () => void },
): { shown: Shown; destroy: () => Promise<void> } {
  const folderName = folderOpt ? validateFolderName(folderOpt.name) : null
  sessionStarted = true
  launcherRendered = false
  clearDocument()

  let currentLook: Look = { ...initialLook }
  let closing = false
  let terminated = false
  let booted = false
  let drawnSent = false
  let failedSent = false
  let pendingFocus = false
  let shellExited = false
  let lastCols = 80
  let lastRows = 24
  let transcript = ''
  let drawnTimer: ReturnType<typeof setTimeout> | null = null
  let closePromise: Promise<void> | null = null
  let destroyPromise: Promise<void> | null = null
  let syncStarted = false
  let term: Terminal | null = null
  let themeCtrl: LiveThemeController | null = null
  let resizeObserver: ResizeObserver | null = null
  let worker: Worker | null = null

  const isMac = isMacPlatform()
  const fetchAbort = new AbortController()
  const relayAbort = new AbortController()
  const forwardedEvents = new WeakSet<KeyboardEvent>()

  let nextRpcId = 1
  const pendingRpc = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>()

  const safeHostOpen = (url: string): void => {
    if (!isOpenableLinkUrl(url)) return
    try {
      host.open(url)
    } catch {}
  }

  const notifyDrawn = (): void => {
    if (drawnSent || closing) return
    drawnSent = true
    if (drawnTimer !== null) {
      clearTimeout(drawnTimer)
      drawnTimer = null
    }
    try {
      host.drawn()
    } catch {}
  }

  const notifyFailed = (words: string): void => {
    if (failedSent || closing) return
    failedSent = true
    if (drawnTimer !== null) {
      clearTimeout(drawnTimer)
      drawnTimer = null
    }
    try {
      host.failed(words)
    } catch {}
  }

  document.documentElement.lang = currentLook.language || 'en'
  document.title = 'sh'
  applyDocumentThemeVars(document.documentElement, currentLook.theme, currentLook.accent)

  const styleEl = document.createElement('style')
  styleEl.dataset.sh = 'page-view'
  styleEl.textContent = PAGE_VIEW_CSS
  document.head.append(styleEl)

  const rootEl = document.createElement('div')
  rootEl.id = 'sh-root'
  applySizeStyle(rootEl, currentLook.size)

  const terminalEl = document.createElement('div')
  terminalEl.id = 'sh-terminal'

  const hintEl = document.createElement('span')
  hintEl.id = 'sh-terminal-exit-hint'
  hintEl.className = 'sr-only'
  hintEl.textContent = 'Press Control plus Backquote to leave the terminal.'

  rootEl.append(terminalEl, hintEl)
  document.body.append(rootEl)

  const sendWorkerInternal = (msg: MainToPackageWorker, transfer: Transferable[] = []): void => {
    if (!worker || terminated) return
    worker.postMessage(msg, transfer)
  }

  const sendWorker = (msg: MainToPackageWorker, transfer: Transferable[] = []): void => {
    if (!worker || closing || terminated) return
    worker.postMessage(msg, transfer)
  }

  const callInternalRpc = <T>(payload: PackageRpcPayload, transfer: Transferable[] = []): Promise<T> => {
    if (!worker || terminated) {
      return Promise.reject(new Error('Terminal session is closed'))
    }
    const id = nextRpcId++
    return new Promise<T>((resolve, reject) => {
      pendingRpc.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      })
      sendWorkerInternal({ ...payload, type: 'rpc', id } as MainToPackageWorker, transfer)
    })
  }

  const callRpc = <T>(payload: PackageRpcPayload, transfer: Transferable[] = []): Promise<T> => {
    if (!worker || closing || terminated) {
      return Promise.reject(new Error('Terminal session is closed'))
    }
    return callInternalRpc<T>(payload, transfer)
  }

  const fitIfVisible = (): void => {
    if (!term || closing) return
    const rect = terminalEl.getBoundingClientRect()
    if (rect.width < MIN_RESIZE_PX || rect.height < MIN_RESIZE_PX) {
      return
    }
    const dims = proposeFullWidthDimensions(terminalEl, term)
    if (!dims || dims.cols < 2 || dims.rows < 2) {
      return
    }
    if (dims.cols !== lastCols || dims.rows !== lastRows) {
      lastCols = dims.cols
      lastRows = dims.rows
      term.resize(dims.cols, dims.rows)
      sendWorker({ type: 'pty:resize', cols: dims.cols, rows: dims.rows })
    }
  }

  const maybeForwardKey = (ev: KeyboardEvent): boolean => {
    if (ev.type !== 'keydown') return false
    if (!shouldForwardKey(extractPressedKey(ev), isMac)) return false
    if (!forwardedEvents.has(ev)) {
      forwardedEvents.add(ev)
      ev.preventDefault()
      ev.stopPropagation()
      try {
        host.key(extractPressedKey(ev))
      } catch {}
    }
    return true
  }

  const onWindowFocus = (): void => {
    if (closing || !term) return
    const active = document.activeElement
    if (!(active instanceof Node && terminalEl.contains(active))) {
      term.focus()
    }
  }

  const onWindowKeyDown = (ev: KeyboardEvent): void => {
    if (maybeForwardKey(ev)) return
    if (closing || !term) return
    if (ev.isComposing || ev.keyCode === 229) return
    const active = document.activeElement
    if (
      (active instanceof Node && terminalEl.contains(active)) ||
      (ev.target instanceof Node && terminalEl.contains(ev.target))
    ) {
      return
    }
    term.focus()
    const inputHandler = (term as unknown as {
      inputHandler?: { handleKeyDown?: (event: KeyboardEvent) => void }
    }).inputHandler
    inputHandler?.handleKeyDown?.(ev)
  }

  const onAnchorActivate = (ev: MouseEvent): void => {
    if (ev.type === 'auxclick' && ev.button !== 1) return
    const target = ev.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a[href]')
    if (!(anchor instanceof HTMLAnchorElement)) return
    if (anchor.hasAttribute('download')) return
    const href = anchor.href
    if (!href || !isOpenableLinkUrl(href)) return
    ev.preventDefault()
    ev.stopPropagation()
    safeHostOpen(href)
  }

  const onRootPointerDown = (ev: PointerEvent): void => {
    if (ev.target === rootEl || ev.target === terminalEl) {
      term?.focus()
    }
  }

  const origWindowOpen = window.open.bind(window)
  window.open = ((url?: string | URL) => {
    if (url !== undefined) {
      safeHostOpen(String(url))
    }
    return null
  }) as typeof window.open

  window.addEventListener('keydown', onWindowKeyDown, true)
  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('click', onAnchorActivate, true)
  window.addEventListener('auxclick', onAnchorActivate, true)
  rootEl.addEventListener('pointerdown', onRootPointerDown)

  const syncController = createCloudSyncController(createFknCloudPort(), {
    flush: () => callInternalRpc<FlushResult>({ method: 'fs:flush' }),
    readFile: (path: string) => callInternalRpc<Uint8Array>({ method: 'fs:read', path }),
    applyRemote: (merged, files) => {
      const copied = files.map((f) => ({ path: f.path, data: new Uint8Array(f.data) }))
      return callInternalRpc<boolean>(
        { method: 'fs:applyRemote', merged, files: copied },
        copied.map((f) => f.data.buffer),
      )
    },
    replaceRemote: (manifest, files) => {
      const copied = files.map((f) => ({ path: f.path, data: new Uint8Array(f.data) }))
      return callInternalRpc<boolean>(
        { method: 'fs:replaceRemote', manifest, files: copied },
        copied.map((f) => f.data.buffer),
      )
    },
  })

  let lastAuthState = syncController.getState().authState
  const unsubAuth = syncController.onStateChange((sync) => {
    if (sync.authState === 'unknown' || sync.authState === lastAuthState) return
    const prev = lastAuthState
    lastAuthState = sync.authState
    if (sync.authState === 'signed-in') {
      sendWorker({ type: 'net:account-changed', signedIn: true })
    } else if (prev === 'signed-in') {
      sendWorker({ type: 'net:account-changed', signedIn: false })
    }
  })

  const w = new Worker(new URL(__SH_PACKAGE_ASSETS__.workerUrl, import.meta.url), {
    type: 'module',
    name: 'sh-vm',
  })
  worker = w

  // Initialize PageFolderFs synchronously so host folder calls work even before asset downloads finish.
  w.postMessage({
    type: 'sh:init',
    folderName,
    readOnly: !currentLook.canEdit,
  } satisfies MainToPackageWorker)

  const relayPromise = relayWorker(w, { unregisterSignal: relayAbort.signal }).catch(() => {})
  const ghosttyPromise = initGhostty()
  const assetsPromise = Promise.all([
    fetchChunks(__SH_PACKAGE_ASSETS__.kernelChunks, __SH_PACKAGE_ASSETS__.kernelSize, fetchAbort.signal),
    fetchChunks(__SH_PACKAGE_ASSETS__.distroChunks, __SH_PACKAGE_ASSETS__.distroSize, fetchAbort.signal),
    fetchOptionalAsset(__SH_PACKAGE_ASSETS__.busyboxSuidApk, fetchAbort.signal),
  ])

  const startBoot = async (): Promise<void> => {
    try {
      await ghosttyPromise
      if (closing) return

      const initialFontSize = applySizeStyle(rootEl, currentLook.size)
      const terminal = new Terminal({
        fontFamily: TERMINAL_FONT_FAMILY,
        fontSize: initialFontSize,
        cursorBlink: true,
        scrollback: 5000,
        theme: resolveTerminalTheme(currentLook.theme, currentLook.accent),
      })
      terminal.open(terminalEl)
      patchTerminalRenderer(terminal)
      terminal.textarea?.setAttribute('aria-describedby', hintEl.id)
      terminal.attachCustomKeyEventHandler((ev) => maybeForwardKey(ev))

      term = terminal
      themeCtrl = createLiveThemeController(terminal, currentLook.theme, currentLook.accent)

      resizeObserver = new ResizeObserver(() => fitIfVisible())
      resizeObserver.observe(terminalEl)
      fitIfVisible()

      if (pendingFocus) {
        pendingFocus = false
        window.focus()
        terminal.focus()
      }

      terminal.onData((data) => {
        if (closing) return
        if (shellExited) {
          if (data.includes('\r') || data.includes('\n')) {
            shellExited = false
            terminal.reset()
            void rebootWithAssets()
          }
          return
        }
        sendWorker({ type: 'pty:input', data })
      })

      const [kernelBytes, distroBytes, busyboxSuidApk] = await assetsPromise
      if (closing) return

      fitIfVisible()
      const kernelCopy = kernelBytes.slice()
      const distroCopy = distroBytes.slice()
      const apkCopy = busyboxSuidApk ? busyboxSuidApk.slice() : null
      const transfers: Transferable[] = [kernelCopy.buffer, distroCopy.buffer]
      if (apkCopy) transfers.push(apkCopy.buffer)
      sendWorker(
        {
          type: 'boot',
          kernelBytes: kernelCopy,
          distroBytes: distroCopy,
          busyboxSuidApk: apkCopy,
          cols: lastCols,
          rows: lastRows,
        },
        transfers,
      )
    } catch (err) {
      if (closing || isAbortError(err)) return
      notifyFailed(err instanceof Error ? err.message : String(err))
    }
  }

  const rebootWithAssets = async (): Promise<void> => {
    try {
      const [kernelBytes, distroBytes, busyboxSuidApk] = await assetsPromise
      if (closing) return
      const kernelCopy = kernelBytes.slice()
      const distroCopy = distroBytes.slice()
      const apkCopy = busyboxSuidApk ? busyboxSuidApk.slice() : null
      const transfers: Transferable[] = [kernelCopy.buffer, distroCopy.buffer]
      if (apkCopy) transfers.push(apkCopy.buffer)
      sendWorker(
        {
          type: 'boot',
          kernelBytes: kernelCopy,
          distroBytes: distroCopy,
          busyboxSuidApk: apkCopy,
          cols: lastCols,
          rows: lastRows,
        },
        transfers,
      )
    } catch (err) {
      if (closing) return
      term?.write(`\r\n[sh] error: ${err instanceof Error ? err.message : String(err)}\r\n`)
    }
  }

  w.addEventListener('error', (ev) => {
    if (closing) return
    const message = ev.message || 'Worker failed to load'
    if (drawnSent) {
      term?.write(`\r\n[sh] error: ${message}\r\n`)
    } else {
      notifyFailed(message)
    }
  })

  w.addEventListener('message', (event: MessageEvent<PackageWorkerToMain>) => {
    if (terminated) return
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'rpc:result') {
      const entry = pendingRpc.get(msg.id)
      if (!entry) return
      pendingRpc.delete(msg.id)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(new Error(msg.error))
      return
    }
    if (closing) return
    switch (msg.type) {
      case 'boot:unsupported':
        notifyFailed(`Unsupported browser: ${msg.problems.join('; ')}`)
        break
      case 'boot:error':
        shellExited = true
        if (drawnSent) {
          term?.write(`\r\n[sh] error: ${msg.message}; press Enter to restart\r\n`)
        } else {
          notifyFailed(msg.message)
        }
        break
      case 'boot:ready':
        booted = true
        if (!drawnSent && drawnTimer === null) {
          drawnTimer = setTimeout(() => {
            drawnTimer = null
            notifyDrawn()
          }, DRAWN_FALLBACK_MS)
        }
        void relayPromise.then(() => {
          if (closing) return
          if (!syncStarted) {
            syncStarted = true
            void syncController.start()
          } else {
            void syncController.syncNow()
          }
        })
        break
      case 'pty:output':
        term?.write(msg.data)
        if (!drawnSent) {
          transcript += textDecoder.decode(msg.data, { stream: true })
          if (transcript.length > 8192) {
            transcript = transcript.slice(-4096)
          }
          if (hasShellPrompt(transcript)) {
            notifyDrawn()
          }
        }
        break
      case 'pty:exit':
        shellExited = true
        term?.write(`\r\n${formatShellExitMessage(msg.summary)}\r\n`)
        break
      case 'fs:persisted':
        syncController.notifyLocalPersisted()
        break
      case 'folder:changed':
        if (folderOpt) {
          try {
            folderOpt.changed()
          } catch {}
        }
        break
      case 'log':
        console.debug('[sh-vm]', msg.message)
        break
      case 'host:download':
        try {
          triggerDownload(msg.filename, msg.data, msg.mimeType)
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
        sendWorker({
          type: 'host:response',
          reqId: msg.reqId,
          ok: false,
          error: 'fsaa is not available inside an embedded frame; open https://sh.fkn.app/ to mount a host folder',
        })
        break
      case 'host:fsaa-cancel':
      case 'host:fsaa-release':
        break
      case 'host:fsaa-rpc':
        sendWorker({
          type: 'host:response',
          reqId: msg.reqId,
          ok: false,
          code: 'ENODEV',
          error: 'Host folder mounts are unavailable inside an embedded frame',
        })
        break
    }
  })

  void startBoot()

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      closing = true
      if (drawnTimer !== null) {
        clearTimeout(drawnTimer)
        drawnTimer = null
      }
      fetchAbort.abort()
      unsubAuth()
      window.removeEventListener('keydown', onWindowKeyDown, true)
      window.removeEventListener('focus', onWindowFocus)
      window.removeEventListener('click', onAnchorActivate, true)
      window.removeEventListener('auxclick', onAnchorActivate, true)
      rootEl.removeEventListener('pointerdown', onRootPointerDown)
      window.open = origWindowOpen
      resizeObserver?.disconnect()
      resizeObserver = null
      themeCtrl?.dispose()
      themeCtrl = null
      term?.dispose()
      term = null
      rootEl.remove()
      styleEl.remove()

      await withTimeout(callInternalRpc({ method: 'shutdown' }), CLOSE_SHUTDOWN_TIMEOUT_MS)

      if (booted && syncController.getState().accountName) {
        await withTimeout(syncController.syncNow().catch(() => {}), CLOSE_SYNC_TIMEOUT_MS)
      }
      syncController.stop()
    })()
    return closePromise
  }

  const destroy = (): Promise<void> => {
    if (destroyPromise) return destroyPromise
    destroyPromise = (async () => {
      await close()
      if (terminated) return
      terminated = true
      window.removeEventListener('pagehide', onPageHide)
      for (const pending of pendingRpc.values()) {
        pending.reject(new Error('Terminal session closed'))
      }
      pendingRpc.clear()
      relayAbort.abort()
      w.terminate()
      worker = null
      if (activeDestroy === destroy) {
        activeDestroy = null
      }
    })()
    return destroyPromise
  }

  const onPageHide = (): void => {
    void destroy()
  }
  window.addEventListener('pagehide', onPageHide)

  activeDestroy = destroy

  const folder: Folder | undefined = folderOpt
    ? {
        walk: () =>
          callInternalRpc<Array<{ path: string; type: string; stamp: string; read?: string }>>({
            method: 'folder:walk',
          }),
        read: (path: string) => callInternalRpc<Uint8Array>({ method: 'folder:read', path }),
        write: (path: string, data: Uint8Array, stamp?: string) => {
          const copy = new Uint8Array(data)
          return callRpc<string | false>(
            { method: 'folder:write', path, data: copy, ...(stamp !== undefined ? { stamp } : {}) },
            [copy.buffer],
          )
        },
        remove: (path: string, stamp?: string) =>
          callRpc<boolean>({
            method: 'folder:remove',
            path,
            ...(stamp !== undefined ? { stamp } : {}),
          }),
      }
    : undefined

  const shown: Shown = {
    look(next: Partial<Look>): void {
      if (closing) return
      currentLook = { ...currentLook, ...next }
      if (next.language !== undefined) {
        document.documentElement.lang = currentLook.language || 'en'
      }
      if (next.theme !== undefined || next.accent !== undefined) {
        applyDocumentThemeVars(document.documentElement, currentLook.theme, currentLook.accent)
        themeCtrl?.apply(currentLook.theme, currentLook.accent)
      }
      if (next.size !== undefined) {
        const fontSize = applySizeStyle(rootEl, currentLook.size)
        if (term) {
          term.options.fontSize = fontSize
          fitIfVisible()
        }
      }
      if (next.canEdit !== undefined && folderOpt) {
        sendWorker({ type: 'folder:set-readonly', readOnly: !currentLook.canEdit })
      }
    },
    focus(): void {
      if (closing) return
      if (term) {
        window.focus()
        term.focus()
      } else {
        pendingFocus = true
      }
    },
    close,
    ...(folder ? { folder } : {}),
  }

  return { shown, destroy }
}

packages.onConnect(
  (conn, { closed }) => {
    mountedByHost = true
    if (conn.protocol !== null && conn.protocol !== 'page-view@1') {
      throw new Error(`Unsupported protocol: ${conn.protocol}`)
    }
    const pageView: PageView = {
      async show(look, host, folder) {
        if (activeDestroy) {
          await activeDestroy()
        }
        const { shown, destroy } = createSession(look, host, folder)
        void closed.then(() => destroy())
        return shown
      },
    }
    return pageView
  },
)

if (typeof window !== 'undefined') {
  if (window.parent === window) {
    renderLauncher()
  } else {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window.parent) return
      const type = (ev.data as { type?: string } | null)?.type
      if (type === 'fkn-packages-mount' || type === 'fkn-packages-port') {
        mountedByHost = true
      }
    })
    setTimeout(() => {
      if (!mountedByHost && !sessionStarted) {
        renderLauncher()
      }
    }, LAUNCHER_FALLBACK_MS)
  }
}
