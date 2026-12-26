import './node-shims.ts'
import { checkSupport, createKernel, MemoryFs, type KernelInstance, type Pty } from 'unkernel/web'

import { fetchGuestBootstrapAssets, GUEST_MACHINE, initGuestEnvironment } from './guest-init.ts'
import { createHostTools, WORKSPACE_MOUNT_PATH, type HostToolsBridge } from './host-tools.ts'
import { hasOverlongName, normalizePath } from './manifest.ts'
import { createFknNetStack, warmFknDataPlane } from './net-fkn.ts'
import type { FknNetStack } from './net-stack.ts'
import { OpfsStore } from './opfs-store.ts'
import type {
  BootTimings,
  FsEntryInfo,
  MainToWorker,
  WorkerToMain,
} from './protocol.ts'
import { createWorkspaceEngine } from './workspace-fs.ts'

const post = (msg: WorkerToMain, transfer: Transferable[] = []): void => {
  self.postMessage(msg, transfer)
}

const memFs = new MemoryFs()
const opfs = new OpfsStore()
const workspace = createWorkspaceEngine(memFs, opfs, {
  onPersisted: (revision) => post({ type: 'fs:persisted', revision }),
  onChanged: (change) => post({ type: 'fs:changed', change }),
  onLog: (message) => post({ type: 'log', message }),
})

let vm: KernelInstance | null = null
let bootGen = 0
let netStack: FknNetStack | null = null
let pty: Pty | null = null
let ptyWriteChain: Promise<void> = Promise.resolve()
// What the page sends before the PTY exists, applied once it does.
let ptySize = { cols: 80, rows: 24 }
const typeahead: Array<string | Uint8Array> = []
let nextHostReqId = 1

interface PendingHostReq {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

const pendingHostReqs = new Map<number, PendingHostReq>()

const callHost = <T>(build: (reqId: number) => WorkerToMain, transfer: Transferable[] = []): Promise<T> => {
  const reqId = nextHostReqId++
  return new Promise<T>((resolve, reject) => {
    pendingHostReqs.set(reqId, { resolve: (val) => resolve(val as T), reject })
    post(build(reqId), transfer)
  })
}

const hostBridge: HostToolsBridge = {
  downloadFile: (filename, data, mimeType) => {
    const copy = new Uint8Array(data)
    return callHost<void>(
      (reqId) => ({ type: 'host:download', reqId, filename, data: copy, mimeType }),
      [copy.buffer],
    )
  },
  pickFsaaDirectory: (mountPath, readOnly) =>
    callHost<{ mountId: number; folderName: string }>((reqId) => ({
      type: 'host:fsaa-pick',
      reqId,
      mountPath,
      readOnly,
    })),
  cancelFsaaPick: async (mountPath) => {
    post({ type: 'host:fsaa-cancel', mountPath })
  },
  releaseFsaaMount: async (mountId) => {
    post({ type: 'host:fsaa-release', mountId })
  },
  fsaaRpc: (mountId, op, transfer = []) =>
    callHost<unknown>((reqId) => ({ type: 'host:fsaa-rpc', reqId, mountId, op }), transfer),
}

const hostTools = createHostTools({
  getKernel: () => vm,
  bridge: hostBridge,
})

const writablePath = (path: string): string => {
  const normalized = normalizePath(path)
  if (hasOverlongName(normalized)) throw new Error(`ENAMETOOLONG: ${normalized}`)
  return normalized
}

const writePty = (data: string | Uint8Array): void => {
  const target = pty
  if (!target) {
    typeahead.push(data)
    return
  }
  ptyWriteChain = ptyWriteChain
    .then(() => target.write(data))
    .catch((err: unknown) => {
      post({
        type: 'log',
        message: `pty write failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    })
}

const listDir = (dirPath: string): FsEntryInfo[] => {
  const base = normalizePath(dirPath)
  const names = memFs.list(base)
  const entries: FsEntryInfo[] = []
  for (const name of names) {
    const full = base === '/' ? `/${name}` : `${base}/${name}`
    const st = memFs.stat(full)
    if (!st) continue
    entries.push({
      name,
      path: full,
      type: st.type,
      size: st.size ?? 0,
      mode: st.mode ?? (st.type === 'dir' ? 0o755 : 0o644),
      mtimeMs: st.mtimeMs ?? Date.now(),
      target: st.type === 'symlink' ? memFs.readlink(full) : undefined,
    })
  }
  entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1
    if (a.type !== 'dir' && b.type === 'dir') return 1
    return a.name.localeCompare(b.name)
  })
  return entries
}

async function bootVm(): Promise<void> {
  const myGen = ++bootGen
  ptyWriteChain = Promise.resolve()

  const oldPty = pty
  const oldVm = vm
  pty = null
  vm = null
  if (oldPty) {
    try {
      oldPty.close()
    } catch {}
  }
  if (oldVm) {
    await oldVm.stop({ code: 0, reason: 'restart' }).catch(() => {})
  }
  if (myGen !== bootGen) return

  const support = await checkSupport()
  if (myGen !== bootGen) return
  if (!support.ok) {
    post({ type: 'boot:unsupported', problems: support.problems, report: support })
    return
  }

  await workspace.hydrate()
  if (myGen !== bootGen) return

  const bootStart = performance.now()
  let compileMs: number | null = null
  const log = (message: string): void => post({ type: 'log', message })
  const bootstrapPromise = fetchGuestBootstrapAssets(log)

  await hostTools.cleanup()
  if (myGen !== bootGen) return
  netStack?.close()
  const stack = createFknNetStack({ log })
  netStack = stack

  let kernel: KernelInstance
  try {
    kernel = await createKernel({
      distro: '/distros/alpine.erofs',
      net: stack,
      mounts: {
        [WORKSPACE_MOUNT_PATH]: memFs,
      },
      commands: hostTools.commands,
      ...GUEST_MACHINE,
      consoleSize: ptySize,
      log,
      onProgress: (p) => {
        post({ type: 'boot:progress', stage: p.stage })
        if (p.stage === 'compiled') {
          compileMs = Math.round(p.ms)
        }
      },
    })
  } catch (err) {
    if (netStack === stack) netStack = null
    stack.close()
    throw err
  }

  if (myGen !== bootGen) {
    if (netStack === stack) netStack = null
    stack.close()
    await kernel.stop({ code: 0, reason: 'cancelled-during-boot' }).catch(() => {})
    return
  }

  vm = kernel
  const kernelReadyMs = Math.round(performance.now() - bootStart)
  const bootstrapAssets = await bootstrapPromise
  if (myGen !== bootGen) {
    if (vm === kernel) {
      vm = null
      if (netStack === stack) netStack = null
      stack.close()
      await kernel.stop({ code: 0, reason: 'cancelled-during-boot' }).catch(() => {})
    }
    return
  }
  await initGuestEnvironment(kernel, bootstrapAssets, log)
  if (myGen !== bootGen) {
    if (vm === kernel) {
      vm = null
      if (netStack === stack) netStack = null
      stack.close()
      await kernel.stop({ code: 0, reason: 'cancelled-during-boot' }).catch(() => {})
    }
    return
  }

  const shell = await kernel.spawn(undefined, undefined, ptySize)
  if (myGen !== bootGen) {
    try {
      shell.close()
    } catch {}
    if (vm === kernel) {
      vm = null
      if (netStack === stack) netStack = null
      stack.close()
      await kernel.stop({ code: 0, reason: 'cancelled-during-boot' }).catch(() => {})
    }
    return
  }
  pty = shell
  if (shell.cols !== ptySize.cols || shell.rows !== ptySize.rows) shell.resize(ptySize.cols, ptySize.rows)
  for (const data of typeahead.splice(0)) writePty(data)
  const spawnedMs = Math.round(performance.now() - bootStart)
  const stats = kernel.stats()

  const timings: BootTimings = {
    compileMs,
    kernelReadyMs,
    spawnedMs,
    firstOutputMs: null,
    memoryMiB: kernel.memoryMiB,
    cpus: stats.cpus,
    jit: true,
  }
  post({ type: 'boot:ready', timings, support })

  void (async () => {
    const reader = shell.output.getReader()
    let sawFirst = false
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          if (!sawFirst) {
            sawFirst = true
            post({ type: 'pty:first-output', ms: Math.round(performance.now() - bootStart) })
          }
          const copy = new Uint8Array(value)
          post({ type: 'pty:output', data: copy }, [copy.buffer])
        }
      }
    } finally {
      reader.releaseLock()
    }
  })()

  void shell.ended.then(
    (end) => {
      if (myGen === bootGen) post({ type: 'pty:exit', summary: JSON.stringify(end) })
    },
    (err: unknown) => {
      if (myGen === bootGen) {
        post({ type: 'pty:exit', summary: err instanceof Error ? err.message : String(err) })
      }
    },
  )
}

async function handleRpc(msg: Extract<MainToWorker, { type: 'rpc' }>): Promise<void> {
  try {
    let result: unknown
    switch (msg.method) {
      case 'fs:list':
        result = listDir(msg.path)
        break
      case 'fs:read':
        result = memFs.readFile(normalizePath(msg.path))
        break
      case 'fs:write':
        memFs.writeFile(
          writablePath(msg.path),
          msg.data,
          msg.mode !== undefined ? { mode: msg.mode } : undefined,
        )
        workspace.schedulePersist()
        result = true
        break
      case 'fs:mkdir':
        memFs.mkdirp(writablePath(msg.path), msg.mode !== undefined ? { mode: msg.mode } : undefined)
        workspace.schedulePersist()
        result = true
        break
      case 'fs:rm':
        memFs.rm(normalizePath(msg.path), { recursive: true, force: true })
        workspace.schedulePersist()
        result = true
        break
      case 'fs:rename':
        memFs.move(normalizePath(msg.from), normalizePath(msg.to))
        workspace.schedulePersist()
        result = true
        break
      case 'fs:chmod':
        memFs.setattr(normalizePath(msg.path), { mode: msg.mode })
        workspace.schedulePersist()
        result = true
        break
      case 'fs:flush':
        result = await workspace.flush()
        break
      case 'fs:applyRemote':
        result = await workspace.applyRemote(msg.merged, msg.files)
        break
      case 'fs:replaceRemote':
        result = await workspace.replaceRemote(msg.manifest, msg.files)
        break
      case 'net:ready':
        await warmFknDataPlane()
        result = true
        break
      case 'net:status':
        result = netStack
          ? netStack.getIpTunnelStatus()
          : { state: 'disabled', ipv4: null, mtu: null, blockedReason: null }
        break
      case 'exec': {
        if (!vm) throw new Error('Kernel is not booted yet')
        result = await vm.exec(msg.cmd, msg.args, msg.opts)
        break
      }
      case 'shutdown': {
        await hostTools.cleanup()
        for (const pending of pendingHostReqs.values()) {
          pending.reject(new Error('VM shutdown'))
        }
        pendingHostReqs.clear()
        await workspace.flush()
        workspace.dispose()
        if (netStack) {
          netStack.close()
          netStack = null
        }
        if (vm) {
          await vm.stop({ code: 0, reason: 'reset' })
          vm = null
          pty = null
          ptyWriteChain = Promise.resolve()
        }
        result = true
        break
      }
    }
    if (result instanceof Uint8Array) {
      const copy = new Uint8Array(result)
      post({ type: 'rpc:result', id: msg.id, ok: true, result: copy }, [copy.buffer])
    } else {
      post({ type: 'rpc:result', id: msg.id, ok: true, result })
    }
  } catch (err: unknown) {
    post({
      type: 'rpc:result',
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

self.addEventListener('message', (event: MessageEvent<MainToWorker>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'boot') {
    ptySize = { cols: msg.cols, rows: msg.rows }
    void bootVm().catch((err: unknown) => {
      post({
        type: 'boot:error',
        message: err instanceof Error ? err.message : String(err),
      })
    })
    return
  }
  if (msg.type === 'pty:input') {
    writePty(msg.data)
    return
  }
  if (msg.type === 'pty:resize') {
    ptySize = { cols: msg.cols, rows: msg.rows }
    pty?.resize(msg.cols, msg.rows)
    return
  }
  if (msg.type === 'net:account-changed') {
    netStack?.onAccountChanged(msg.signedIn)
    return
  }
  if (msg.type === 'host:response') {
    const pending = pendingHostReqs.get(msg.reqId)
    if (!pending) return
    pendingHostReqs.delete(msg.reqId)
    if (msg.ok) {
      pending.resolve(msg.result)
    } else {
      const err = Object.assign(new Error(msg.error), msg.code ? { code: msg.code } : undefined)
      pending.reject(err)
    }
    return
  }
  if (msg.type === 'rpc') {
    void handleRpc(msg)
  }
})
