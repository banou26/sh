import {
  FS_DEFAULT_OWNER,
  FsError,
  type Fs,
  type FsAttr,
  type FsDirEntry,
  type FsFile,
  type FsOpenFlags,
  type FsSetAttr,
} from 'unkernel/web'

export interface FsaaWritable {
  write(data: Uint8Array<ArrayBuffer> | string): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

export interface FsaaFileHandle {
  readonly kind: 'file'
  readonly name: string
  getFile(): Promise<File>
  createWritable(): Promise<FsaaWritable>
  move?(dest: FsaaDirectoryHandle, newName?: string): Promise<void>
}

export interface FsaaDirectoryHandle {
  readonly kind: 'directory'
  readonly name: string
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsaaFileHandle>
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsaaDirectoryHandle>
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>
  entries(): AsyncIterable<[string, FsaaFileHandle | FsaaDirectoryHandle]>
  move?(dest: FsaaDirectoryHandle, newName?: string): Promise<void>
}

export type FsaaRpcOp =
  | { kind: 'getattr'; path: string }
  | { kind: 'readdir'; path: string }
  | { kind: 'open'; path: string; flags: FsOpenFlags }
  | { kind: 'create'; path: string; mode: number }
  | { kind: 'mkdir'; path: string; mode: number }
  | { kind: 'remove'; path: string; dir: boolean }
  | { kind: 'rename'; from: string; to: string }
  | { kind: 'setattr'; path: string; attr: FsSetAttr }
  | { kind: 'file:read'; fid: number; offset: number; length: number }
  | { kind: 'file:write'; fid: number; offset: number; data: Uint8Array }
  | { kind: 'file:getattr'; fid: number }
  | { kind: 'file:setattr'; fid: number; attr: FsSetAttr }
  | { kind: 'file:fsync'; fid: number }
  | { kind: 'file:close'; fid: number }

export interface FsaaRpcServerResult {
  ok: true
  result: unknown
  transfer: Transferable[]
}

export interface FsaaRpcServerError {
  ok: false
  error: string
  code: string
}

export interface FsaaRpcServer {
  handle(op: FsaaRpcOp): Promise<FsaaRpcServerResult | FsaaRpcServerError>
  closeAll(): Promise<void>
}

function domErrorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
    ? err.name
    : ''
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function toFsError(err: unknown, context: string): FsError {
  if (err instanceof FsError) return err
  const name = domErrorName(err)
  const msg = `${context}: ${errorMessage(err)}`
  switch (name) {
    case 'NotFoundError':
      return new FsError('ENOENT', msg)
    case 'NotAllowedError':
    case 'SecurityError':
      return new FsError('EACCES', msg)
    case 'TypeMismatchError':
      return new FsError('ENOTDIR', msg)
    case 'InvalidModificationError':
      return new FsError('ENOTEMPTY', msg)
    case 'NoModificationAllowedError':
      return new FsError('EBUSY', msg)
    case 'QuotaExceededError':
      return new FsError('ENOSPC', msg)
    default:
      return new FsError('EIO', msg)
  }
}

function normalizePosixSegments(path: string): { normalized: string; parts: string[] } {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) {
    throw new FsError('EINVAL', `Invalid path: ${String(path)}`)
  }
  const parts = path.split('/').filter((seg) => seg.length > 0)
  for (const seg of parts) {
    if (seg === '.' || seg === '..') {
      throw new FsError('EINVAL', `Non-normalized path: ${path}`)
    }
  }
  return {
    normalized: parts.length === 0 ? '/' : `/${parts.join('/')}`,
    parts,
  }
}

async function resolveDirParts(
  root: FsaaDirectoryHandle,
  dirParts: readonly string[],
): Promise<FsaaDirectoryHandle> {
  let cur = root
  for (let i = 0; i < dirParts.length; i++) {
    const seg = dirParts[i]!
    try {
      cur = await cur.getDirectoryHandle(seg)
    } catch (err) {
      throw toFsError(err, `/${dirParts.slice(0, i + 1).join('/')}`)
    }
  }
  return cur
}

async function findChild(
  parent: FsaaDirectoryHandle,
  name: string,
  fullPath: string,
): Promise<FsaaFileHandle | FsaaDirectoryHandle | null> {
  try {
    return await parent.getFileHandle(name)
  } catch (err) {
    const nameErr = domErrorName(err)
    if (nameErr === 'TypeMismatchError') {
      try {
        return await parent.getDirectoryHandle(name)
      } catch (dirErr) {
        if (domErrorName(dirErr) === 'NotFoundError') return null
        throw toFsError(dirErr, fullPath)
      }
    }
    if (nameErr === 'NotFoundError') return null
    throw toFsError(err, fullPath)
  }
}

async function isDirectoryEmpty(dir: FsaaDirectoryHandle): Promise<boolean> {
  for await (const _entry of dir.entries()) {
    return false
  }
  return true
}

function resizeBuffer(buf: Uint8Array, nextSize: number): Uint8Array<ArrayBuffer> {
  if (!Number.isFinite(nextSize) || nextSize < 0) {
    throw new FsError('EINVAL', `Invalid size: ${String(nextSize)}`)
  }
  const len = Math.floor(nextSize)
  const out = new Uint8Array(len)
  out.set(buf.subarray(0, Math.min(buf.length, len)))
  return out
}

async function writeWholeFile(handle: FsaaFileHandle, bytes: Uint8Array, path: string): Promise<void> {
  let writable: FsaaWritable | undefined
  try {
    writable = await handle.createWritable()
    await writable.write(bytes.slice())
    await writable.close()
  } catch (err) {
    await writable?.abort?.().catch(() => {})
    throw toFsError(err, path)
  }
}

async function copyEntryInto(
  src: FsaaFileHandle | FsaaDirectoryHandle,
  destParent: FsaaDirectoryHandle,
  destName: string,
  path: string,
): Promise<void> {
  if (src.kind === 'file') {
    const file = await src.getFile()
    const bytes = new Uint8Array(await file.arrayBuffer())
    const destFile = await destParent.getFileHandle(destName, { create: true })
    await writeWholeFile(destFile, bytes, path)
    return
  }
  const destDir = await destParent.getDirectoryHandle(destName, { create: true })
  for await (const [childName, childHandle] of src.entries()) {
    await copyEntryInto(childHandle, destDir, childName, `${path}/${childName}`)
  }
}

function createWritableFsFile(
  handle: FsaaFileHandle,
  path: string,
  mode: number,
  initialData: Uint8Array<ArrayBuffer>,
  initialDirty: boolean,
  initialMtimeMs: number,
  append: boolean,
): FsFile {
  let data = initialData
  let dirty = initialDirty
  let mtimeMs = initialMtimeMs
  let writeSeq = 0
  let flushChain: Promise<void> = Promise.resolve()

  const flushSerialized = (): Promise<void> => {
    const run = flushChain.then(async () => {
      if (!dirty) return
      const seqAtStart = writeSeq
      const snapshot = data.slice()
      dirty = false
      try {
        await writeWholeFile(handle, snapshot, path)
      } catch (err) {
        if (writeSeq === seqAtStart) {
          dirty = true
        }
        throw err
      }
    })
    flushChain = run.catch(() => {})
    return run
  }

  return {
    read(offset: number, length: number): Uint8Array {
      if (offset < 0 || length < 0) {
        throw new FsError('EINVAL', `Invalid read range on ${path}`)
      }
      if (offset >= data.length || length === 0) return new Uint8Array(0)
      return data.slice(offset, Math.min(data.length, offset + length))
    },
    write(offset: number, chunk: Uint8Array): number {
      const targetOffset = append ? data.length : offset
      if (targetOffset < 0) {
        throw new FsError('EINVAL', `Negative write offset on ${path}`)
      }
      const end = targetOffset + chunk.length
      if (end > data.length) {
        data = resizeBuffer(data, end)
      }
      data.set(chunk, targetOffset)
      mtimeMs = Date.now()
      writeSeq++
      dirty = true
      return chunk.length
    },
    getattr(): FsAttr {
      return {
        type: 'file',
        mode,
        uid: FS_DEFAULT_OWNER,
        gid: FS_DEFAULT_OWNER,
        size: data.length,
        mtimeMs,
        version: 0,
      }
    },
    setattr(attr: FsSetAttr): void {
      if (attr.size !== undefined && attr.size !== data.length) {
        data = resizeBuffer(data, attr.size)
        mtimeMs = Date.now()
        writeSeq++
        dirty = true
      } else if (attr.mtimeMs !== undefined) {
        mtimeMs = attr.mtimeMs
      }
    },
    fsync(): Promise<void> {
      return flushSerialized()
    },
    close(): Promise<void> {
      return flushSerialized()
    },
  }
}

export function createFsaaHandleFs(
  root: FsaaDirectoryHandle,
  opts: { readOnly?: boolean } = {},
): Fs {
  const readOnly = Boolean(opts.readOnly)
  const dirMode = readOnly ? 0o555 : 0o755
  const fileMode = readOnly ? 0o444 : 0o644

  const dirAttr = (): FsAttr => ({
    type: 'dir',
    mode: dirMode,
    uid: FS_DEFAULT_OWNER,
    gid: FS_DEFAULT_OWNER,
    version: 0,
  })

  const fileAttrFromFile = (file: File): FsAttr => ({
    type: 'file',
    mode: fileMode,
    uid: FS_DEFAULT_OWNER,
    gid: FS_DEFAULT_OWNER,
    size: file.size,
    mtimeMs: file.lastModified,
    version: 0,
  })

  return {
    async getattr(path: string): Promise<FsAttr> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (parts.length === 0) return dirAttr()
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const child = await findChild(parent, parts[parts.length - 1]!, normalized)
      if (!child) throw new FsError('ENOENT', `No such file or directory: ${normalized}`)
      if (child.kind === 'directory') return dirAttr()
      try {
        return fileAttrFromFile(await child.getFile())
      } catch (err) {
        throw toFsError(err, normalized)
      }
    },

    async readdir(path: string): Promise<FsDirEntry[]> {
      const { normalized, parts } = normalizePosixSegments(path)
      const dir =
        parts.length === 0
          ? root
          : await (async () => {
              const parent = await resolveDirParts(root, parts.slice(0, -1))
              const child = await findChild(parent, parts[parts.length - 1]!, normalized)
              if (!child) throw new FsError('ENOENT', `No such directory: ${normalized}`)
              if (child.kind !== 'directory') {
                throw new FsError('ENOTDIR', `Not a directory: ${normalized}`)
              }
              return child
            })()

      const entries: FsDirEntry[] = []
      try {
        for await (const [name, handle] of dir.entries()) {
          entries.push({
            name,
            type: handle.kind === 'directory' ? 'dir' : 'file',
          })
        }
      } catch (err) {
        throw toFsError(err, normalized)
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      return entries
    },

    async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (parts.length === 0) throw new FsError('EISDIR', `Is a directory: ${normalized}`)
      if (flags.write && readOnly) {
        throw new FsError('EROFS', `Read-only mount: ${normalized}`)
      }
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const child = await findChild(parent, parts[parts.length - 1]!, normalized)
      if (!child) throw new FsError('ENOENT', `No such file: ${normalized}`)
      if (child.kind === 'directory') throw new FsError('EISDIR', `Is a directory: ${normalized}`)

      if (!flags.write) {
        return {
          async read(offset: number, length: number): Promise<Uint8Array> {
            if (offset < 0 || length < 0) {
              throw new FsError('EINVAL', `Invalid read range on ${normalized}`)
            }
            try {
              const file = await child.getFile()
              if (offset >= file.size || length === 0) return new Uint8Array(0)
              const end = Math.min(file.size, offset + length)
              return new Uint8Array(await file.slice(offset, end).arrayBuffer())
            } catch (err) {
              throw toFsError(err, normalized)
            }
          },
          async getattr(): Promise<FsAttr> {
            try {
              return fileAttrFromFile(await child.getFile())
            } catch (err) {
              throw toFsError(err, normalized)
            }
          },
          close(): void {},
        }
      }

      if (flags.truncate) {
        await writeWholeFile(child, new Uint8Array(0), normalized)
        return createWritableFsFile(
          child,
          normalized,
          fileMode,
          new Uint8Array(0),
          false,
          Date.now(),
          flags.append,
        )
      }

      let file: File
      let bytes: Uint8Array<ArrayBuffer>
      try {
        file = await child.getFile()
        bytes = new Uint8Array(await file.arrayBuffer())
      } catch (err) {
        throw toFsError(err, normalized)
      }
      return createWritableFsFile(
        child,
        normalized,
        fileMode,
        bytes,
        false,
        file.lastModified,
        flags.append,
      )
    },

    async create(path: string, _mode: number): Promise<FsFile> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (readOnly) throw new FsError('EROFS', `Read-only mount: ${normalized}`)
      if (parts.length === 0) throw new FsError('EEXIST', normalized)
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const name = parts[parts.length - 1]!
      const existing = await findChild(parent, name, normalized)
      if (existing) throw new FsError('EEXIST', `Already exists: ${normalized}`)

      let handle: FsaaFileHandle
      try {
        handle = await parent.getFileHandle(name, { create: true })
        const writable = await handle.createWritable()
        await writable.close()
      } catch (err) {
        throw toFsError(err, normalized)
      }
      return createWritableFsFile(handle, normalized, fileMode, new Uint8Array(0), false, Date.now(), false)
    },

    async mkdir(path: string, _mode: number): Promise<void> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (readOnly) throw new FsError('EROFS', `Read-only mount: ${normalized}`)
      if (parts.length === 0) throw new FsError('EEXIST', normalized)
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const name = parts[parts.length - 1]!
      const existing = await findChild(parent, name, normalized)
      if (existing) throw new FsError('EEXIST', `Already exists: ${normalized}`)
      try {
        await parent.getDirectoryHandle(name, { create: true })
      } catch (err) {
        throw toFsError(err, normalized)
      }
    },

    async remove(path: string, dir: boolean): Promise<void> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (readOnly) throw new FsError('EROFS', `Read-only mount: ${normalized}`)
      if (parts.length === 0) throw new FsError('EBUSY', `Cannot remove root directory: ${normalized}`)
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const name = parts[parts.length - 1]!
      const target = await findChild(parent, name, normalized)
      if (!target) throw new FsError('ENOENT', `No such file or directory: ${normalized}`)
      if (dir && target.kind !== 'directory') {
        throw new FsError('ENOTDIR', `Not a directory: ${normalized}`)
      }
      if (!dir && target.kind === 'directory') {
        throw new FsError('EISDIR', `Is a directory: ${normalized}`)
      }
      if (dir) {
        try {
          if (!(await isDirectoryEmpty(target as FsaaDirectoryHandle))) {
            throw new FsError('ENOTEMPTY', `Directory not empty: ${normalized}`)
          }
        } catch (err) {
          throw toFsError(err, normalized)
        }
      }
      try {
        await parent.removeEntry(name)
      } catch (err) {
        throw toFsError(err, normalized)
      }
    },

    async rename(from: string, to: string): Promise<void> {
      const srcNorm = normalizePosixSegments(from)
      const dstNorm = normalizePosixSegments(to)
      if (readOnly) throw new FsError('EROFS', `Read-only mount: ${srcNorm.normalized}`)
      if (srcNorm.parts.length === 0 || dstNorm.parts.length === 0) {
        throw new FsError('EBUSY', `Cannot rename root directory`)
      }

      const srcParent = await resolveDirParts(root, srcNorm.parts.slice(0, -1))
      const srcName = srcNorm.parts[srcNorm.parts.length - 1]!
      const src = await findChild(srcParent, srcName, srcNorm.normalized)
      if (!src) throw new FsError('ENOENT', `No such file or directory: ${srcNorm.normalized}`)

      if (srcNorm.normalized === dstNorm.normalized) return
      if (src.kind === 'directory' && dstNorm.normalized.startsWith(`${srcNorm.normalized}/`)) {
        throw new FsError('EINVAL', `Cannot move directory into itself: ${dstNorm.normalized}`)
      }

      const dstParent = await resolveDirParts(root, dstNorm.parts.slice(0, -1))
      const dstName = dstNorm.parts[dstNorm.parts.length - 1]!
      const dst = await findChild(dstParent, dstName, dstNorm.normalized)

      if (dst) {
        if (src.kind === 'directory' && dst.kind !== 'directory') {
          throw new FsError('ENOTDIR', `Cannot overwrite non-directory with directory: ${dstNorm.normalized}`)
        }
        if (src.kind === 'file' && dst.kind === 'directory') {
          throw new FsError('EISDIR', `Cannot overwrite directory with file: ${dstNorm.normalized}`)
        }
        if (src.kind === 'directory' && dst.kind === 'directory') {
          if (!(await isDirectoryEmpty(dst))) {
            throw new FsError('ENOTEMPTY', `Target directory not empty: ${dstNorm.normalized}`)
          }
        }
      }

      if (typeof src.move === 'function') {
        try {
          if (src.kind === 'directory' && dst?.kind === 'directory') {
            await dstParent.removeEntry(dstName)
          }
          await src.move(dstParent, dstName)
          return
        } catch (err) {
          const nameErr = domErrorName(err)
          if (nameErr === 'NotAllowedError' || nameErr === 'SecurityError') {
            throw toFsError(err, dstNorm.normalized)
          }
          // Fall back to copy + remove when move() fails across directory states.
        }
      }

      try {
        await copyEntryInto(src, dstParent, dstName, dstNorm.normalized)
        await srcParent.removeEntry(srcName, src.kind === 'directory' ? { recursive: true } : undefined)
      } catch (err) {
        throw toFsError(err, dstNorm.normalized)
      }
    },

    async setattr(path: string, attr: FsSetAttr): Promise<void> {
      const { normalized, parts } = normalizePosixSegments(path)
      if (attr.size === undefined) return
      if (readOnly) throw new FsError('EROFS', `Read-only mount: ${normalized}`)
      if (parts.length === 0) throw new FsError('EISDIR', normalized)
      const parent = await resolveDirParts(root, parts.slice(0, -1))
      const target = await findChild(parent, parts[parts.length - 1]!, normalized)
      if (!target) throw new FsError('ENOENT', `No such file or directory: ${normalized}`)
      if (target.kind === 'directory') throw new FsError('EISDIR', `Is a directory: ${normalized}`)
      try {
        const current = new Uint8Array(await (await target.getFile()).arrayBuffer())
        const resized = resizeBuffer(current, attr.size)
        await writeWholeFile(target, resized, normalized)
      } catch (err) {
        throw toFsError(err, normalized)
      }
    },
  }
}

export function createFsaaRpcServer(fs: Fs): FsaaRpcServer {
  let nextFid = 1
  const openFiles = new Map<number, FsFile>()

  const getFile = (fid: number): FsFile => {
    const file = openFiles.get(fid)
    if (!file) throw new FsError('EBADF', `Invalid file descriptor: ${fid}`)
    return file
  }

  return {
    async handle(op: FsaaRpcOp): Promise<FsaaRpcServerResult | FsaaRpcServerError> {
      try {
        let result: unknown = undefined
        const transfer: Transferable[] = []
        switch (op.kind) {
          case 'getattr':
            result = await fs.getattr(op.path)
            break
          case 'readdir':
            result = await fs.readdir(op.path)
            break
          case 'open': {
            const file = await fs.open(op.path, op.flags)
            const fid = nextFid++
            openFiles.set(fid, file)
            result = { fid, writable: typeof file.write === 'function' }
            break
          }
          case 'create': {
            if (!fs.create) throw new FsError('EROFS', `Read-only mount: ${op.path}`)
            const file = await fs.create(op.path, op.mode)
            const fid = nextFid++
            openFiles.set(fid, file)
            result = { fid, writable: true }
            break
          }
          case 'mkdir':
            if (!fs.mkdir) throw new FsError('EROFS', `Read-only mount: ${op.path}`)
            await fs.mkdir(op.path, op.mode)
            break
          case 'remove':
            if (!fs.remove) throw new FsError('EROFS', `Read-only mount: ${op.path}`)
            await fs.remove(op.path, op.dir)
            break
          case 'rename':
            if (!fs.rename) throw new FsError('EROFS', `Read-only mount: ${op.from}`)
            await fs.rename(op.from, op.to)
            break
          case 'setattr':
            if (!fs.setattr) throw new FsError('EROFS', `Read-only mount: ${op.path}`)
            await fs.setattr(op.path, op.attr)
            break
          case 'file:read': {
            const bytes = await getFile(op.fid).read(op.offset, op.length)
            const copy = new Uint8Array(bytes)
            result = copy
            transfer.push(copy.buffer)
            break
          }
          case 'file:write': {
            const file = getFile(op.fid)
            if (!file.write) throw new FsError('EACCES', 'File not opened for writing')
            result = await file.write(op.offset, op.data)
            break
          }
          case 'file:getattr': {
            const file = getFile(op.fid)
            if (!file.getattr) throw new FsError('EIO', 'File does not support getattr')
            result = await file.getattr()
            break
          }
          case 'file:setattr': {
            const file = getFile(op.fid)
            if (file.setattr) await file.setattr(op.attr)
            break
          }
          case 'file:fsync': {
            const file = getFile(op.fid)
            if (file.fsync) await file.fsync()
            break
          }
          case 'file:close': {
            const file = openFiles.get(op.fid)
            if (file) {
              openFiles.delete(op.fid)
              if (file.close) await file.close()
            }
            break
          }
        }
        return { ok: true, result, transfer }
      } catch (err) {
        const fsErr = toFsError(err, 'fsaa')
        return { ok: false, error: fsErr.message, code: fsErr.code }
      }
    },

    async closeAll(): Promise<void> {
      const files = [...openFiles.values()]
      openFiles.clear()
      for (const file of files) {
        await Promise.resolve(file.close?.()).catch(() => {})
      }
      await Promise.resolve(fs.close?.()).catch(() => {})
    },
  }
}

export function createRemoteFsaaFs(
  invoke: (op: FsaaRpcOp, transfer?: Transferable[]) => Promise<unknown>,
  opts: { readOnly?: boolean } = {},
): Fs {
  const readOnly = Boolean(opts.readOnly)

  const call = async <T>(op: FsaaRpcOp, transfer: Transferable[] = []): Promise<T> => {
    try {
      return (await invoke(op, transfer)) as T
    } catch (err) {
      if (err instanceof FsError) throw err
      const code =
        err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? err.code
          : 'EIO'
      throw new FsError(code, errorMessage(err))
    }
  }

  const wrapFile = (fid: number, writable: boolean): FsFile => {
    const file: FsFile = {
      read: (offset, length) => call<Uint8Array>({ kind: 'file:read', fid, offset, length }),
      getattr: () => call<FsAttr>({ kind: 'file:getattr', fid }),
      close: () => call<void>({ kind: 'file:close', fid }),
    }
    if (writable) {
      file.write = (offset, data) => {
        const copy = new Uint8Array(data)
        return call<number>({ kind: 'file:write', fid, offset, data: copy }, [copy.buffer])
      }
      file.setattr = (attr) => call<void>({ kind: 'file:setattr', fid, attr })
      file.fsync = () => call<void>({ kind: 'file:fsync', fid })
    }
    return file
  }

  const fs: Fs = {
    getattr: (path) => call<FsAttr>({ kind: 'getattr', path }),
    readdir: (path) => call<FsDirEntry[]>({ kind: 'readdir', path }),
    async open(path, flags) {
      const opened = await call<{ fid: number; writable: boolean }>({ kind: 'open', path, flags })
      return wrapFile(opened.fid, opened.writable)
    },
  }

  if (!readOnly) {
    fs.create = async (path, mode) => {
      const opened = await call<{ fid: number; writable: boolean }>({ kind: 'create', path, mode })
      return wrapFile(opened.fid, opened.writable)
    }
    fs.mkdir = (path, mode) => call<void>({ kind: 'mkdir', path, mode })
    fs.remove = (path, dir) => call<void>({ kind: 'remove', path, dir })
    fs.rename = (from, to) => call<void>({ kind: 'rename', from, to })
    fs.setattr = (path, attr) => call<void>({ kind: 'setattr', path, attr })
  }

  return fs
}
