import '../node-shims.ts'
import { BaseDisk, checkSupport, createKernel, MemoryFs, type DiskBase, type KernelInstance, type Pty } from 'unkernel/web'

import { GUEST_MACHINE, initGuestEnvironment } from '../guest-init.ts'
import { createHostTools, WORKSPACE_MOUNT_PATH, type HostToolsBridge } from '../host-tools.ts'
import { createFknNetStack } from '../net-fkn.ts'
import type { FknNetStack } from '../net-stack.ts'
import { OpfsStore } from '../opfs-store.ts'
import { folderMountPath, PageFolderFs, validateFolderName } from '../page-folder.ts'
import { createWorkspaceEngine } from '../workspace-fs.ts'
import type { MainToPackageWorker, PackageWorkerToMain } from './protocol.ts'

class MemoryDiskBase implements DiskBase {
  readonly size: number
  readonly identity: string
  readonly #bytes: Uint8Array

  constructor(bytes: Uint8Array, identity: string) {
    this.#bytes = bytes
    this.size = bytes.byteLength
    this.identity = identity
  }

  read(off: number, len: number): Uint8Array {
    if (off >= this.#bytes.byteLength || len <= 0) {
      return new Uint8Array(0)
    }
    return this.#bytes.subarray(off, Math.min(this.#bytes.byteLength, off + len))
  }
}

const post = (msg: PackageWorkerToMain, transfer: Transferable[] = []): void => {
  self.postMessage(msg, transfer)
}

const memFs = new MemoryFs()
const opfs = new OpfsStore()
const workspace = createWorkspaceEngine(memFs, opfs, {
  onPersisted: (revision) => post({ type: 'fs:persisted', revision }),
  onLog: (message) => post({ type: 'log', message }),
})

let pageFolderName: string | null = null
let pageFolder: PageFolderFs | null = null
let folderNotifyQueued = false
let disposed = false
let bootGen = 0

let vm: KernelInstance | null = null
let netStack: FknNetStack | null = null
let pty: Pty | null = null
let ptyWriteChain: Promise<void> = Promise.resolve()
let ptySize = { cols: 80, rows: 24 }
const typeahead: Array<string | Uint8Array> = []
let nextHostReqId = 1

const pendingHostReqs = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()

const callHost = <T>(build: (reqId: number) => PackageWorkerToMain, transfer: Transferable[] = []): Promise<T> => {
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

const queueFolderChanged = (): void => {
  if (folderNotifyQueued || disposed) return
  folderNotifyQueued = true
  queueMicrotask(() => {
    folderNotifyQueued = false
    if (!disposed) post({ type: 'folder:changed' })
  })
}

function initFolder(folderName: string | null, readOnly: boolean): void {
  pageFolder?.dispose()
  pageFolder = null
  pageFolderName = null
  if (folderName === null) return
  const valid = validateFolderName(folderName)
  pageFolderName = valid
  pageFolder = new PageFolderFs({
    readOnly,
    onGuestChange: queueFolderChanged,
  })
}

async function bootVm(msg: Extract<MainToPackageWorker, { type: 'boot' }>): Promise<void> {
  if (disposed) return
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
  pageFolder?.releaseOpenHandles()
  if (disposed || myGen !== bootGen) return

  const support = await checkSupport()
  if (disposed || myGen !== bootGen) return
  if (!support.ok) {
    post({ type: 'boot:unsupported', problems: support.problems, report: support })
    return
  }

  await workspace.hydrate()
  if (disposed || myGen !== bootGen) return

  const log = (message: string): void => post({ type: 'log', message })
  await hostTools.cleanup()
  if (disposed || myGen !== bootGen) return
  netStack?.close()
  const stack = createFknNetStack({ log })
  netStack = stack

  const mounts: Record<string, MemoryFs | PageFolderFs> = {
    [WORKSPACE_MOUNT_PATH]: memFs,
  }
  if (pageFolder && pageFolderName) {
    mounts[folderMountPath(pageFolderName)] = pageFolder
  }

  let kernel: KernelInstance
  try {
    kernel = await createKernel({
      worker: false,
      cpus: 1,
      kernel: msg.kernelBytes,
      distro: new BaseDisk(new MemoryDiskBase(msg.distroBytes, `alpine:${msg.distroBytes.byteLength}`)),
      net: stack,
      mounts,
      commands: hostTools.commands,
      ...GUEST_MACHINE,
      consoleSize: ptySize,
      log,
    })
  } catch (err) {
    if (netStack === stack) netStack = null
    stack.close()
    throw err
  }

  if (disposed || myGen !== bootGen) {
    if (netStack === stack) netStack = null
    stack.close()
    await kernel.stop({ code: 0, reason: 'closed-during-boot' }).catch(() => {})
    return
  }

  vm = kernel
  await initGuestEnvironment(kernel, { busyboxSuidApk: msg.busyboxSuidApk }, log)
  if (disposed || myGen !== bootGen) {
    if (vm === kernel) {
      vm = null
      if (netStack === stack) netStack = null
      stack.close()
      await kernel.stop({ code: 0, reason: 'cancelled-during-boot' }).catch(() => {})
    }
    return
  }

  const spawnOpts = pageFolderName
    ? {
        ...ptySize,
        cwd: folderMountPath(pageFolderName),
        env: { _sh_help_shown: '1' },
      }
    : ptySize

  const shell = await kernel.spawn(undefined, undefined, spawnOpts)
  if (disposed || myGen !== bootGen) {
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
  if (shell.cols !== ptySize.cols || shell.rows !== ptySize.rows) {
    shell.resize(ptySize.cols, ptySize.rows)
  }
  for (const data of typeahead.splice(0)) writePty(data)

  post({ type: 'boot:ready', support })

  void (async () => {
    const reader = shell.output.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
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
      if (!disposed && myGen === bootGen) post({ type: 'pty:exit', summary: JSON.stringify(end) })
    },
    (err: unknown) => {
      if (!disposed && myGen === bootGen) {
        post({ type: 'pty:exit', summary: err instanceof Error ? err.message : String(err) })
      }
    },
  )
}

async function handleRpc(msg: Extract<MainToPackageWorker, { type: 'rpc' }>): Promise<void> {
  try {
    let result: unknown
    switch (msg.method) {
      case 'fs:flush':
        result = await workspace.flush()
        break
      case 'fs:read':
        result = memFs.readFile(msg.path)
        break
      case 'fs:applyRemote':
        result = await workspace.applyRemote(msg.merged, msg.files)
        break
      case 'fs:replaceRemote':
        result = await workspace.replaceRemote(msg.manifest, msg.files)
        break
      case 'folder:walk':
        if (!pageFolder) throw new Error('No folder is mounted')
        result = pageFolder.walk()
        break
      case 'folder:read':
        if (!pageFolder) throw new Error('No folder is mounted')
        result = pageFolder.read(msg.path)
        break
      case 'folder:write':
        if (!pageFolder) throw new Error('No folder is mounted')
        result = pageFolder.write(msg.path, msg.data, msg.stamp)
        break
      case 'folder:remove':
        if (!pageFolder) throw new Error('No folder is mounted')
        result = pageFolder.removeEntry(msg.path, msg.stamp)
        break
      case 'shutdown': {
        disposed = true
        ++bootGen
        const closingPty = pty
        pty = null
        if (closingPty) {
          try {
            closingPty.close()
          } catch {}
        }
        if (vm) {
          const closing = vm
          vm = null
          ptyWriteChain = Promise.resolve()
          await closing.stop({ code: 0, reason: 'close' }).catch(() => {})
        }
        pageFolder?.releaseOpenHandles()
        pageFolder?.dispose()
        await hostTools.cleanup()
        for (const pending of pendingHostReqs.values()) {
          pending.reject(new Error('VM shutdown'))
        }
        pendingHostReqs.clear()
        if (netStack) {
          netStack.close()
          netStack = null
        }
        await workspace.flush().catch(() => {})
        workspace.dispose()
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

self.addEventListener('message', (event: MessageEvent<MainToPackageWorker>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'sh:init') {
    try {
      initFolder(msg.folderName, msg.readOnly)
    } catch (err) {
      post({
        type: 'boot:error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }
  if (msg.type === 'boot') {
    ptySize = { cols: msg.cols, rows: msg.rows }
    void bootVm(msg).catch((err: unknown) => {
      if (!disposed) {
        post({
          type: 'boot:error',
          message: err instanceof Error ? err.message : String(err),
        })
      }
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
  if (msg.type === 'folder:set-readonly') {
    pageFolder?.setReadOnly(msg.readOnly)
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
