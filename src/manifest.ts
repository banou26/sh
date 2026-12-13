export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_CLOUD_OBJECT_BYTES = 100_000_000
export const DEFAULT_SEED_TIMESTAMP = 1

export type PersistedFileEntry = {
  type: 'file'
  mode: number
  size: number
  mtimeMs: number
  updatedAt: number
  sha256: string
  blobKey: string
}

export type PersistedDirEntry = {
  type: 'dir'
  mode: number
  mtimeMs: number
  updatedAt: number
}

export type PersistedSymlinkEntry = {
  type: 'symlink'
  target: string
  mode: number
  mtimeMs: number
  updatedAt: number
}

export type PersistedDeletedEntry = {
  type: 'deleted'
  deletedAt: number
}

export type PersistedEntry =
  | PersistedFileEntry
  | PersistedDirEntry
  | PersistedSymlinkEntry
  | PersistedDeletedEntry

export type PersistedManifest = {
  v: 1
  updatedAt: number
  workspaceId?: string
  entries: Record<string, PersistedEntry>
}

export type MergeResult = {
  merged: PersistedManifest
  /** Paths whose local MemoryFs/OPFS entry must be updated or removed. */
  toApplyLocally: string[]
  /** Live file paths in `toApplyLocally` whose bytes must be fetched from cloud.fs. */
  toDownloadBlobs: string[]
  /** Live file paths whose bytes must be uploaded to cloud.fs. */
  toUpload: string[]
  remoteDirty: boolean
}

export const normalizePath = (p: string): string => {
  const parts: string[] = []
  for (const part of p.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') throw new Error(`Invalid path: ${p}`)
    parts.push(part)
  }
  return parts.length === 0 ? '/' : `/${parts.join('/')}`
}

const utf8 = new TextEncoder()

/** Whether a path has a name over NAME_MAX (255 bytes): the guest stops listing a directory at such a name and cannot remove it. */
export const hasOverlongName = (path: string): boolean =>
  path.split('/').some((name) => utf8.encode(name).length > 255)

export const pathDepth = (p: string): number => (p === '/' ? 0 : p.split('/').length - 1)

export const parentPath = (p: string): string => {
  const norm = normalizePath(p)
  if (norm === '/') return '/'
  const idx = norm.lastIndexOf('/')
  return idx <= 0 ? '/' : norm.slice(0, idx)
}

export const sha256Hex = async (data: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(data)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const validateHashSegment = (sha256: string): string => {
  if (
    !sha256 ||
    sha256 === '.' ||
    sha256 === '..' ||
    sha256.includes('/') ||
    sha256.includes('\\') ||
    CONTROL_CHAR_RE.test(sha256)
  ) {
    throw new Error(`Invalid content hash: ${sha256}`)
  }
  return sha256
}

/** Generate a random opaque identifier without exposing file names or hashes. */
export const createOpaqueId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Derive the content-addressed OPFS blob filename for a SHA-256 hex digest. */
export const opfsBlobNameForHash = (sha256: string): string => validateHashSegment(sha256)

export const CLOUD_BLOB_PREFIX = 'sh/blobs/'

/** Generate a random opaque `@fkn/lib/cloud/fs` blob key (`sh/blobs/<id>`). */
export const createCloudBlobKey = (): string => `${CLOUD_BLOB_PREFIX}${createOpaqueId()}`

export const entryTimestamp = (entry: PersistedEntry): number =>
  entry.type === 'deleted' ? entry.deletedAt : entry.updatedAt

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const isEntryValid = (entry: unknown): entry is PersistedEntry => {
  if (!entry || typeof entry !== 'object') return false
  const e = entry as Record<string, unknown>
  switch (e.type) {
    case 'file':
      return (
        isFiniteNumber(e.mode) &&
        isFiniteNumber(e.size) &&
        e.size >= 0 &&
        isFiniteNumber(e.mtimeMs) &&
        isFiniteNumber(e.updatedAt) &&
        typeof e.sha256 === 'string' &&
        e.sha256.length > 0 &&
        e.sha256 !== '.' &&
        e.sha256 !== '..' &&
        !e.sha256.includes('/') &&
        !e.sha256.includes('\\') &&
        !CONTROL_CHAR_RE.test(e.sha256) &&
        typeof e.blobKey === 'string' &&
        e.blobKey.length > 0 &&
        !e.blobKey.startsWith('/')
      )
    case 'dir':
      return isFiniteNumber(e.mode) && isFiniteNumber(e.mtimeMs) && isFiniteNumber(e.updatedAt)
    case 'symlink':
      return (
        typeof e.target === 'string' &&
        isFiniteNumber(e.mode) &&
        isFiniteNumber(e.mtimeMs) &&
        isFiniteNumber(e.updatedAt)
      )
    case 'deleted':
      return isFiniteNumber(e.deletedAt)
    default:
      return false
  }
}

/** Also deletes, in place, the entries with an overlong name, so that one such name does not discard the whole manifest. */
export const isManifestValid = (raw: unknown): raw is PersistedManifest => {
  if (!raw || typeof raw !== 'object') return false
  const m = raw as Record<string, unknown>
  if (m.v !== 1 || !isFiniteNumber(m.updatedAt)) return false
  if (
    m.workspaceId !== undefined &&
    (typeof m.workspaceId !== 'string' || m.workspaceId.length === 0 || m.workspaceId.length > 128)
  ) {
    return false
  }
  if (!m.entries || typeof m.entries !== 'object' || Array.isArray(m.entries)) return false
  for (const [key, val] of Object.entries(m.entries as Record<string, unknown>)) {
    if (!key.startsWith('/') || key === '/' || key.includes('\0')) return false
    try {
      if (normalizePath(key) !== key) return false
    } catch {
      return false
    }
    if (!isEntryValid(val)) return false
    if (hasOverlongName(key)) delete (m.entries as Record<string, unknown>)[key]
  }
  return true
}

export const entriesEqual = (a: PersistedEntry | undefined, b: PersistedEntry | undefined): boolean => {
  if (!a || !b) return a === b
  if (a.type !== b.type) return false
  switch (a.type) {
    case 'file': {
      const bf = b as PersistedFileEntry
      return (
        a.mode === bf.mode &&
        a.size === bf.size &&
        a.mtimeMs === bf.mtimeMs &&
        a.updatedAt === bf.updatedAt &&
        a.sha256 === bf.sha256 &&
        a.blobKey === bf.blobKey
      )
    }
    case 'dir': {
      const bd = b as PersistedDirEntry
      return a.mode === bd.mode && a.mtimeMs === bd.mtimeMs && a.updatedAt === bd.updatedAt
    }
    case 'symlink': {
      const bs = b as PersistedSymlinkEntry
      return (
        a.target === bs.target &&
        a.mode === bs.mode &&
        a.mtimeMs === bs.mtimeMs &&
        a.updatedAt === bs.updatedAt
      )
    }
    case 'deleted':
      return a.deletedAt === (b as PersistedDeletedEntry).deletedAt
  }
}

const canonicalSortKey = (e: PersistedEntry): string => {
  switch (e.type) {
    case 'deleted':
      return `0:${e.deletedAt}`
    case 'dir':
      return `1:${e.mode}:${e.mtimeMs}`
    case 'symlink':
      return `2:${e.target}:${e.mode}:${e.mtimeMs}`
    case 'file':
      return `3:${e.sha256}:${e.mode}:${e.size}:${e.mtimeMs}:${e.blobKey}`
  }
}

// Symmetric tie-breaker when both sides share an identical timestamp so both devices converge identically.
const pickWinner = (a: PersistedEntry, b: PersistedEntry): PersistedEntry => {
  const ta = entryTimestamp(a)
  const tb = entryTimestamp(b)
  if (ta !== tb) return ta > tb ? a : b
  return canonicalSortKey(a) >= canonicalSortKey(b) ? a : b
}

export const cloneManifest = (m: PersistedManifest): PersistedManifest => ({
  v: 1,
  updatedAt: m.updatedAt,
  ...(m.workspaceId !== undefined ? { workspaceId: m.workspaceId } : {}),
  entries: Object.fromEntries(Object.entries(m.entries).map(([k, v]) => [k, { ...v }])),
})

export const mergeManifests = (
  local: PersistedManifest,
  remote: PersistedManifest,
  nowMs = Date.now(),
): MergeResult => {
  const allPaths = new Set([...Object.keys(local.entries), ...Object.keys(remote.entries)])
  const entries: Record<string, PersistedEntry> = {}

  for (const path of allPaths) {
    const l = local.entries[path]
    const r = remote.entries[path]
    if (l && r) entries[path] = { ...pickWinner(l, r) }
    // A fresh browser's untouched seed stays out of a workspace that already exists: its absence there can be a
    // delete whose tombstone has expired. The tombstone is one tick newer, because a tie goes to the live seed.
    else if (l?.type === 'file' && l.updatedAt === DEFAULT_SEED_TIMESTAMP && remote.workspaceId !== undefined) {
      entries[path] = { type: 'deleted', deletedAt: DEFAULT_SEED_TIMESTAMP + 1 }
    } else if (l) entries[path] = { ...l }
    else if (r) entries[path] = { ...r }
  }

  // Resolve file/symlink vs descendant directory path collisions deterministically.
  const livePaths = Object.keys(entries)
    .filter((p) => entries[p].type !== 'deleted')
    .sort((a, b) => pathDepth(a) - pathDepth(b) || a.localeCompare(b))

  for (const p of livePaths) {
    if (entries[p].type === 'deleted') continue
    const segments = p.split('/').filter(Boolean)
    let prefix = ''
    for (let i = 0; i < segments.length - 1; i++) {
      prefix += `/${segments[i]}`
      const ancestor = entries[prefix]
      if (!ancestor) continue
      if (ancestor.type === 'deleted') {
        const childTs = entryTimestamp(entries[p])
        const dirTs = Math.max(childTs, ancestor.deletedAt + 1)
        const lost = local.entries[prefix]?.type === 'dir' ? local.entries[prefix] : remote.entries[prefix]
        const mode = lost?.type === 'dir' ? lost.mode : 0o755
        entries[prefix] = { type: 'dir', mode, mtimeMs: dirTs, updatedAt: dirTs }
      } else if (ancestor.type !== 'dir') {
        const ancestorTs = entryTimestamp(ancestor)
        const childTs = entryTimestamp(entries[p])
        if (childTs >= ancestorTs) {
          entries[prefix] = { type: 'dir', mode: 0o755, mtimeMs: childTs, updatedAt: childTs }
        } else {
          entries[p] = { type: 'deleted', deletedAt: ancestorTs }
          break
        }
      }
    }
  }

  // Prune expired tombstones only when neither side held a live entry for that path.
  for (const path of Object.keys(entries)) {
    const e = entries[path]
    if (e.type !== 'deleted' || nowMs - e.deletedAt <= TOMBSTONE_TTL_MS) continue
    const l = local.entries[path]
    const r = remote.entries[path]
    const neitherWasLive = (!l || l.type === 'deleted') && (!r || r.type === 'deleted')
    if (neitherWasLive) {
      delete entries[path]
    }
  }

  const workspaceId = remote.workspaceId ?? local.workspaceId
  let remoteDirty =
    (remote.updatedAt === 0 && Object.keys(entries).length > 0) ||
    (workspaceId !== undefined && remote.workspaceId === undefined)
  const toApplyLocally: string[] = []
  const toDownloadBlobs: string[] = []
  const toUpload: string[] = []

  for (const [path, win] of Object.entries(entries)) {
    const l = local.entries[path]
    const r = remote.entries[path]

    if (!entriesEqual(win, l)) {
      if (win.type !== 'deleted' || (l && l.type !== 'deleted')) {
        toApplyLocally.push(path)
      }
      if (win.type === 'file' && (l?.type !== 'file' || l.sha256 !== win.sha256)) {
        toDownloadBlobs.push(path)
      }
    }

    if (!entriesEqual(win, r)) {
      remoteDirty = true
      if (win.type === 'file' && (r?.type !== 'file' || r.sha256 !== win.sha256 || r.blobKey !== win.blobKey)) {
        toUpload.push(path)
      }
    }
  }

  for (const path of Object.keys(remote.entries)) {
    if (!(path in entries)) {
      remoteDirty = true
    }
  }

  const maxUpdatedAt = Object.values(entries).reduce(
    (max, e) => Math.max(max, entryTimestamp(e)),
    Math.max(local.updatedAt, remote.updatedAt),
  )

  return {
    merged: {
      v: 1,
      updatedAt: maxUpdatedAt,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      entries,
    },
    toApplyLocally,
    toDownloadBlobs,
    toUpload,
    remoteDirty,
  }
}
