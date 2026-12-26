import { FsError, MemoryFs, type Fs, type FsAttr, type FsDirEntry, type FsFile, type FsOpenFlags, type FsSetAttr, type FsStatFs } from 'unkernel/web'

const encoder = new TextEncoder()

export const MAX_FOLDER_NAME_BYTES = 128
export const MAX_SEGMENT_BYTES = 255

/**
 * Validate a host-requested mount folder name under `/home/user/<name>`.
 * Rejects `files`, dot-prefixed names, path separators, control chars, empty names, and overlong names.
 */
export function validateFolderName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Folder name must not be empty')
  }
  if (name === 'files') {
    throw new Error('Folder name "files" is reserved for persistent workspace storage')
  }
  if (name === '.' || name === '..' || name.startsWith('.')) {
    throw new Error(`Folder name "${name}" must not start with "."`)
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error(`Folder name "${name}" must not contain path separators or NUL`)
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Folder name "${name}" must not contain control characters`)
    }
  }
  if (encoder.encode(name).byteLength > MAX_FOLDER_NAME_BYTES) {
    throw new Error(`Folder name exceeds ${MAX_FOLDER_NAME_BYTES} bytes`)
  }
  return name
}

/** Return the guest mount path `/home/user/<name>` after validating `name`. */
export function folderMountPath(name: string): string {
  return `/home/user/${validateFolderName(name)}`
}

/**
 * Normalize a host `Folder` path.
 * Every valid path starts with `/`, is not root `/`, and contains no empty, `.`, `..`, backslash, NUL, or overlong segments.
 */
export function normalizeFolderPath(raw: string): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.includes('\0') || raw.includes('\\')) {
    return null
  }
  const stripped = raw.length > 1 ? raw.replace(/\/+$/, '') : raw
  if (stripped === '/' || stripped.length === 0) {
    return null
  }
  const parts = stripped.slice(1).split('/')
  for (const part of parts) {
    if (
      part.length === 0 ||
      part === '.' ||
      part === '..' ||
      encoder.encode(part).byteLength > MAX_SEGMENT_BYTES
    ) {
      return null
    }
  }
  return `/${parts.join('/')}`
}

export interface PageFolderEntry {
  path: string
  type: string
  stamp: string
  read?: string
}

export interface PageFolderFsOptions {
  readOnly?: boolean
  onGuestChange?: () => void
}

/**
 * Host-synchronized folder mounted at `/home/user/<name>` inside `page-view@1`.
 *
 * - Reports `version: 0` over 9p so Linux never keeps stale page-cache data across host writes or `>>` appends.
 * - Appends at the live file size when opened with `O_APPEND`.
 * - Enforces live `readOnly` (`EROFS`) on Linux mutations, including already-open writable handles.
 * - Fires `onGuestChange` only for Linux program mutations, never for host `write`/`remove`.
 * - Keeps real `${ino}:${version}` stamps for atomic host compare-and-swap `write`/`remove`.
 */
export class PageFolderFs implements Fs {
  readonly #mem = new MemoryFs()
  #readOnly: boolean
  readonly #unsubscribe: () => void
  readonly #writersByIno = new Map<number | bigint, number>()
  readonly #readByIno = new Map<number | bigint, string>()
  readonly #readByPath = new Map<string, string>()
  #writerEpoch = 0

  constructor(opts: PageFolderFsOptions = {}) {
    this.#readOnly = Boolean(opts.readOnly)
    this.#unsubscribe = this.#mem.onChange(() => {
      opts.onGuestChange?.()
    })
  }

  isReadOnly(): boolean {
    return this.#readOnly
  }

  setReadOnly(readOnly: boolean): void {
    this.#readOnly = Boolean(readOnly)
  }

  releaseOpenHandles(): void {
    this.#writerEpoch++
    this.#writersByIno.clear()
  }

  close(): void {
    this.releaseOpenHandles()
  }

  dispose(): void {
    this.#unsubscribe()
  }

  #assertWritable(path: string): void {
    if (this.#readOnly) {
      throw new FsError('EROFS', path)
    }
  }

  #maskAttr(attr: FsAttr): FsAttr {
    return { ...attr, version: 0 }
  }

  #stampOf(attr: FsAttr): string {
    return `${String(attr.ino ?? 0)}:${String(attr.version ?? 0)}`
  }

  #normGuestPath(path: string): string | null {
    return normalizeFolderPath(path.startsWith('/') ? path : `/${path}`)
  }

  #recordRead(file: FsFile, path: string, offset: number, length: number, bytes: Uint8Array): Uint8Array {
    if (bytes.byteLength > 0 || (offset === 0 && length > 0)) {
      const st = (file.getattr ? file.getattr() : this.#mem.stat(path)) as FsAttr | undefined
      if (st && st.type === 'file') {
        const ino = st.ino ?? 0
        const stamp = this.#stampOf(st)
        this.#readByIno.set(ino, stamp)
        const norm = this.#normGuestPath(path)
        if (norm && this.#mem.stat(norm)?.ino === ino) {
          this.#readByPath.set(norm, stamp)
        }
      }
    }
    return bytes
  }

  #trackWriter(path: string): () => void {
    const ino = this.#mem.stat(path)?.ino ?? 0
    const epoch = this.#writerEpoch
    this.#writersByIno.set(ino, (this.#writersByIno.get(ino) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      if (epoch !== this.#writerEpoch) return
      const next = (this.#writersByIno.get(ino) ?? 0) - 1
      if (next <= 0) {
        this.#writersByIno.delete(ino)
      } else {
        this.#writersByIno.set(ino, next)
      }
    }
  }

  #wrapFile(file: FsFile, path: string, append: boolean, releaseWriter?: () => void): FsFile {
    const wrapped: FsFile = {
      read: (offset, length) => {
        const res = file.read(offset, length)
        if (res instanceof Promise) {
          return res.then((bytes) => this.#recordRead(file, path, offset, length, bytes))
        }
        return this.#recordRead(file, path, offset, length, res)
      },
      getattr: file.getattr ? () => this.#maskAttr(file.getattr!() as FsAttr) : undefined,
      setattr: file.setattr
        ? (attr) => {
            this.#assertWritable(path)
            return file.setattr!(attr)
          }
        : undefined,
      fsync: file.fsync ? () => file.fsync!() : undefined,
      close: releaseWriter
        ? () => {
            releaseWriter()
            return file.close?.()
          }
        : file.close
          ? () => file.close!()
          : undefined,
    }
    if (file.write) {
      const innerWrite = file.write.bind(file)
      wrapped.write = (offset, data) => {
        this.#assertWritable(path)
        const targetOffset = append && file.getattr ? ((file.getattr() as FsAttr).size ?? 0) : offset
        return innerWrite(targetOffset, data)
      }
    }
    return wrapped
  }

  #parentsAreDirs(normPath: string): boolean {
    const parts = normPath.slice(1).split('/')
    let cur = ''
    for (let i = 0; i < parts.length - 1; i++) {
      cur = `${cur}/${parts[i]}`
      const st = this.#mem.stat(cur)
      if (!st) return true
      if (st.type !== 'dir') return false
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // 9p Fs methods (guest-facing)
  // ---------------------------------------------------------------------------

  getattr(path: string): FsAttr {
    return this.#maskAttr(this.#mem.getattr(path))
  }

  readdir(path: string): FsDirEntry[] {
    return this.#mem.readdir(path)
  }

  readlink(path: string): string {
    return this.#mem.readlink(path)
  }

  statfs(): FsStatFs {
    return this.#mem.statfs()
  }

  open(path: string, flags: FsOpenFlags): FsFile {
    const writable = flags.write || flags.truncate
    if (writable) {
      this.#assertWritable(path)
    }
    const file = this.#mem.open(path, flags)
    const releaseWriter = writable ? this.#trackWriter(path) : undefined
    return this.#wrapFile(file, path, flags.append, releaseWriter)
  }

  create(path: string, mode: number): FsFile {
    this.#assertWritable(path)
    const norm = this.#normGuestPath(path)
    const existing = norm ? this.#mem.stat(norm) : undefined
    const existingRead =
      existing?.type === 'file'
        ? (this.#readByIno.get(existing.ino ?? 0) ?? (norm ? this.#readByPath.get(norm) : undefined))
        : (norm ? this.#readByPath.get(norm) : undefined)
    const file = this.#mem.create(path, mode)
    const created = norm ? this.#mem.stat(norm) : undefined
    if (created?.type === 'file' && existingRead !== undefined) {
      this.#readByIno.set(created.ino ?? 0, existingRead)
      if (norm) {
        this.#readByPath.set(norm, existingRead)
      }
    }
    const releaseWriter = this.#trackWriter(path)
    return this.#wrapFile(file, path, false, releaseWriter)
  }

  mkdir(path: string, mode: number): void {
    this.#assertWritable(path)
    this.#mem.mkdir(path, mode)
  }

  symlink(path: string, target: string): void {
    this.#assertWritable(path)
    this.#mem.symlink(path, target)
  }

  remove(path: string, dir: boolean): void {
    this.#assertWritable(path)
    const norm = this.#normGuestPath(path)
    const existing = norm ? this.#mem.stat(norm) : undefined
    const oldIno = existing?.type === 'file' ? (existing.ino ?? 0) : undefined
    const oldRead =
      oldIno !== undefined
        ? (this.#readByIno.get(oldIno) ?? (norm ? this.#readByPath.get(norm) : undefined))
        : undefined
    this.#mem.remove(path, dir)
    if (oldIno !== undefined) {
      if (norm && oldRead !== undefined) {
        this.#readByPath.set(norm, oldRead)
      }
      this.#readByIno.delete(oldIno)
    }
  }

  rename(from: string, to: string): void {
    this.#assertWritable(from)
    const normFrom = this.#normGuestPath(from)
    const normTo = this.#normGuestPath(to)
    const srcStat = normFrom ? this.#mem.stat(normFrom) : undefined
    const destStat = normTo ? this.#mem.stat(normTo) : undefined
    const srcIno = srcStat?.type === 'file' ? (srcStat.ino ?? 0) : undefined
    const destIno = destStat?.type === 'file' ? (destStat.ino ?? 0) : undefined
    const srcRead =
      srcIno !== undefined
        ? (this.#readByIno.get(srcIno) ?? (normFrom ? this.#readByPath.get(normFrom) : undefined))
        : undefined
    const destRead =
      destIno !== undefined
        ? (this.#readByIno.get(destIno) ?? (normTo ? this.#readByPath.get(normTo) : undefined))
        : (normTo ? this.#readByPath.get(normTo) : undefined)

    this.#mem.rename(from, to)
    if (normFrom && normTo && normFrom === normTo) {
      return
    }
    if (destIno !== undefined && destIno !== srcIno) {
      if (normTo && destRead !== undefined) {
        this.#readByPath.set(normTo, destRead)
      }
      this.#readByIno.delete(destIno)
    }
    if (srcStat?.type === 'file' && srcIno !== undefined) {
      if (normFrom && srcRead !== undefined) {
        this.#readByPath.set(normFrom, srcRead)
      }
      const nextRead = destStat?.type === 'file' ? destRead : (destRead ?? srcRead)
      if (nextRead !== undefined) {
        this.#readByIno.set(srcIno, nextRead)
        if (normTo) {
          this.#readByPath.set(normTo, nextRead)
        }
      } else {
        this.#readByIno.delete(srcIno)
        if (normTo) {
          this.#readByPath.delete(normTo)
        }
      }
    } else if (srcStat?.type === 'dir' && normFrom && normTo) {
      const prefix = `${normFrom}/`
      const copied: Array<[string, string]> = []
      for (const [p, val] of this.#readByPath) {
        if (p.startsWith(prefix)) {
          copied.push([`${normTo}/${p.slice(prefix.length)}`, val])
        }
      }
      for (const [destPath, val] of copied) {
        if (!this.#readByPath.has(destPath)) {
          this.#readByPath.set(destPath, val)
        }
      }
    }
  }

  setattr(path: string, attr: FsSetAttr): void {
    this.#assertWritable(path)
    this.#mem.setattr(path, attr)
  }

  // ---------------------------------------------------------------------------
  // Host Folder methods (never emit onGuestChange, ignore guest readOnly)
  // ---------------------------------------------------------------------------

  walk(): PageFolderEntry[] {
    const entries: PageFolderEntry[] = []
    const visit = (dir: string): void => {
      for (const name of this.#mem.list(dir)) {
        const full = dir === '/' ? `/${name}` : `${dir}/${name}`
        const st = this.#mem.stat(full)
        if (!st) continue
        const entry: PageFolderEntry = {
          path: full,
          type: st.type,
          stamp: this.#stampOf(st),
        }
        if (st.type === 'file') {
          const read = this.#readByIno.get(st.ino ?? 0)
          if (read !== undefined) {
            entry.read = read
          }
        }
        entries.push(entry)
        if (st.type === 'dir') {
          visit(full)
        }
      }
    }
    visit('/')
    return entries
  }

  read(path: string): Uint8Array {
    const norm = normalizeFolderPath(path)
    if (!norm) {
      throw new FsError('EINVAL', `Invalid folder path: ${path}`)
    }
    return this.#mem.readFile(norm)
  }

  write(path: string, data: Uint8Array, stamp?: string): string | false {
    const norm = normalizeFolderPath(path)
    if (!norm) return false
    const existing = this.#mem.stat(norm)
    if (stamp === undefined) {
      if (existing !== undefined) return false
    } else {
      if (!existing || existing.type !== 'file' || this.#stampOf(existing) !== stamp) {
        return false
      }
    }
    if (!this.#parentsAreDirs(norm)) return false
    const copy = new Uint8Array(data)
    this.#mem.writeFile(norm, copy)
    const updated = this.#mem.stat(norm)
    return updated ? this.#stampOf(updated) : false
  }

  removeEntry(path: string, stamp?: string): boolean {
    const norm = normalizeFolderPath(path)
    if (!norm) return false
    const existing = this.#mem.stat(norm)
    if (stamp === undefined) {
      if (!existing) return true
      if (existing.type !== 'dir') return false
      if (this.#mem.list(norm).length > 0) return false
      this.#mem.rm(norm)
      return true
    }
    if (!existing) return false
    if (existing.type === 'dir' && this.#mem.list(norm).length > 0) return false
    if (existing.type === 'file' && (this.#writersByIno.get(existing.ino ?? 0) ?? 0) > 0) return false
    if (this.#stampOf(existing) !== stamp) return false
    const oldIno = existing.type === 'file' ? (existing.ino ?? 0) : undefined
    const oldRead =
      oldIno !== undefined
        ? (this.#readByIno.get(oldIno) ?? this.#readByPath.get(norm))
        : undefined
    this.#mem.rm(norm)
    if (oldIno !== undefined) {
      if (oldRead !== undefined) {
        this.#readByPath.set(norm, oldRead)
      }
      this.#readByIno.delete(oldIno)
    }
    return true
  }
}
