import { describe, expect, it } from 'vitest'

import {
  cloneManifest,
  createCloudBlobKey,
  isManifestValid,
  mergeManifests,
  normalizePath,
  opfsBlobNameForHash,
  sha256Hex,
  TOMBSTONE_TTL_MS,
  type PersistedManifest,
} from '../src/manifest.ts'

describe('normalizePath and opaque cloud blob keys', () => {
  it('normalizes slashes and rejects parent traversal', () => {
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('///a/./b/')).toBe('/a/b')
    expect(() => normalizePath('/a/../b')).toThrow('Invalid path')
  })

  it('derives random opaque cloud keys without leaking file paths or plaintext sha256', async () => {
    const hash = await sha256Hex(new TextEncoder().encode('PRIVATE-KEY'))
    expect(opfsBlobNameForHash(hash)).toBe(hash)

    const k1 = createCloudBlobKey()
    const k2 = createCloudBlobKey()
    expect(k1.startsWith('sh/blobs/')).toBe(true)
    expect(k2.startsWith('sh/blobs/')).toBe(true)
    expect(k1).not.toBe(k2)
    expect(k1).not.toContain('id_ed25519')
    expect(k1).not.toContain(hash)
    expect(() => opfsBlobNameForHash('../escape')).toThrow('Invalid content hash')
    expect(() => opfsBlobNameForHash('')).toThrow('Invalid content hash')
  })

  it('validates and preserves workspaceId across clone and merge', () => {
    expect(
      isManifestValid({
        v: 1,
        updatedAt: 10,
        workspaceId: 'ws-1',
        entries: {},
      }),
    ).toBe(true)
    expect(
      isManifestValid({
        v: 1,
        updatedAt: 10,
        workspaceId: '',
        entries: {},
      }),
    ).toBe(false)

    const cloned = cloneManifest({ v: 1, updatedAt: 10, workspaceId: 'ws-a', entries: {} })
    expect(cloned.workspaceId).toBe('ws-a')
  })

  it('drops entries with a name over 255 bytes instead of rejecting the manifest', () => {
    const long = `${'报'.repeat(90)}.pdf`
    const dir = { type: 'dir', mode: 0o755, mtimeMs: 1, updatedAt: 1 } as const
    const manifest = {
      v: 1,
      updatedAt: 10,
      entries: { '/ok': dir, [`/${long}`]: dir, [`/${long}/inner`]: dir, [`/ok/${'z'.repeat(256)}`]: dir, '/ok/fits': dir },
    }
    expect(isManifestValid(manifest)).toBe(true)
    expect(Object.keys(manifest.entries)).toEqual(['/ok', '/ok/fits'])
  })
})

describe('mergeManifests', () => {
  it('resolves LWW updates, chmod without blob reupload, and symmetric ties', () => {
    const local: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      workspaceId: 'ws-1',
      entries: {
        '/id_ed25519': {
          type: 'file',
          mode: 0o600,
          size: 32,
          mtimeMs: 100,
          updatedAt: 200,
          sha256: 'abc123',
          blobKey: 'sh/blobs/key-1',
        },
        '/remote-newer.txt': {
          type: 'file',
          mode: 0o644,
          size: 5,
          mtimeMs: 50,
          updatedAt: 50,
          sha256: 'old',
          blobKey: 'sh/blobs/old-1',
        },
      },
    }

    const remote: PersistedManifest = {
      v: 1,
      updatedAt: 150,
      workspaceId: 'ws-1',
      entries: {
        '/id_ed25519': {
          type: 'file',
          mode: 0o644,
          size: 32,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'abc123',
          blobKey: 'sh/blobs/key-1',
        },
        '/remote-newer.txt': {
          type: 'file',
          mode: 0o644,
          size: 7,
          mtimeMs: 150,
          updatedAt: 150,
          sha256: 'new',
          blobKey: 'sh/blobs/new-1',
        },
      },
    }

    const res = mergeManifests(local, remote, 1000)
    expect(res.merged.workspaceId).toBe('ws-1')
    expect(res.merged.entries['/id_ed25519']).toMatchObject({ mode: 0o600, updatedAt: 200 })
    expect(res.toUpload).toEqual([])
    expect(res.remoteDirty).toBe(true)
    expect(res.toApplyLocally).toEqual(['/remote-newer.txt'])
    expect(res.toDownloadBlobs).toEqual(['/remote-newer.txt'])

    const tieA: PersistedManifest = {
      v: 1,
      updatedAt: 500,
      entries: {
        '/tie': {
          type: 'file',
          mode: 0o644,
          size: 1,
          mtimeMs: 500,
          updatedAt: 500,
          sha256: 'aaa',
          blobKey: 'sh/blobs/tie-a',
        },
      },
    }
    const tieB: PersistedManifest = {
      v: 1,
      updatedAt: 500,
      entries: {
        '/tie': {
          type: 'file',
          mode: 0o600,
          size: 1,
          mtimeMs: 500,
          updatedAt: 500,
          sha256: 'bbb',
          blobKey: 'sh/blobs/tie-b',
        },
      },
    }
    const ab = mergeManifests(tieA, tieB, 1000)
    const ba = mergeManifests(tieB, tieA, 1000)
    expect(ab.merged.entries['/tie']).toEqual(ba.merged.entries['/tie'])
  })

  it('propagates tombstones, retains shared content-addressed blobs, and allows resurrection', () => {
    const local: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      entries: {
        '/secret': { type: 'deleted', deletedAt: 200 },
        '/copy': {
          type: 'file',
          mode: 0o644,
          size: 6,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'sharedhash',
          blobKey: 'sh/blobs/shared-1',
        },
        '/removed-dup': { type: 'deleted', deletedAt: 250 },
        '/recreated': {
          type: 'file',
          mode: 0o600,
          size: 4,
          mtimeMs: 300,
          updatedAt: 300,
          sha256: 'fresh',
          blobKey: 'sh/blobs/fresh-1',
        },
      },
    }
    const remote: PersistedManifest = {
      v: 1,
      updatedAt: 150,
      entries: {
        '/secret': {
          type: 'file',
          mode: 0o600,
          size: 10,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'oldsec',
          blobKey: 'sh/blobs/oldsec-1',
        },
        '/copy': {
          type: 'file',
          mode: 0o644,
          size: 6,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'sharedhash',
          blobKey: 'sh/blobs/shared-1',
        },
        '/removed-dup': {
          type: 'file',
          mode: 0o644,
          size: 6,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'sharedhash',
          blobKey: 'sh/blobs/shared-1',
        },
        '/recreated': { type: 'deleted', deletedAt: 150 },
      },
    }

    const res = mergeManifests(local, remote, 1000)
    expect(res.merged.entries['/secret']).toEqual({ type: 'deleted', deletedAt: 200 })
    expect(res.toDeleteRemoteBlobs).toEqual(['sh/blobs/oldsec-1'])
    expect(res.merged.entries['/recreated']).toMatchObject({ type: 'file', sha256: 'fresh' })
    expect(res.toUpload).toEqual(['/recreated'])
  })

  it('preserves empty dirs, symlinks, resolves file-vs-dir collisions, and prunes expired tombstones', () => {
    const now = TOMBSTONE_TTL_MS + 10_000
    const local: PersistedManifest = {
      v: 1,
      updatedAt: 500,
      entries: {
        '/emptydir': { type: 'dir', mode: 0o700, mtimeMs: 500, updatedAt: 500 },
        '/link': { type: 'symlink', target: 'emptydir', mode: 0o777, mtimeMs: 500, updatedAt: 500 },
        '/collide': {
          type: 'file',
          mode: 0o644,
          size: 1,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'c1',
          blobKey: 'sh/blobs/collide-1',
        },
        '/expired': { type: 'deleted', deletedAt: 100 },
      },
    }
    const remote: PersistedManifest = {
      v: 1,
      updatedAt: 400,
      entries: {
        '/collide/child.txt': {
          type: 'file',
          mode: 0o644,
          size: 2,
          mtimeMs: 400,
          updatedAt: 400,
          sha256: 'c2',
          blobKey: 'sh/blobs/collide-2',
        },
      },
    }

    const res = mergeManifests(local, remote, now)
    expect(res.merged.entries['/emptydir']).toMatchObject({ type: 'dir', mode: 0o700 })
    expect(res.merged.entries['/link']).toMatchObject({ type: 'symlink', target: 'emptydir' })
    expect(res.merged.entries['/collide']).toMatchObject({ type: 'dir', mode: 0o755 })
    expect(res.merged.entries['/collide/child.txt']).toMatchObject({ type: 'file', sha256: 'c2' })
    expect(res.merged.entries['/expired']).toBeUndefined()
  })

  it('converges cleanly when a child survives under a deleted ancestor', () => {
    const t0 = Date.now()
    const local: PersistedManifest = {
      v: 1,
      updatedAt: t0 + 10,
      entries: {
        '/sub': { type: 'deleted', deletedAt: t0 + 50 },
      },
    }
    const remote: PersistedManifest = {
      v: 1,
      updatedAt: t0 + 10,
      entries: {
        '/sub/new.txt': {
          type: 'file',
          mode: 0o644,
          size: 2,
          mtimeMs: t0 + 10,
          updatedAt: t0 + 10,
          sha256: 'hh',
          blobKey: 'sh/blobs/new-1',
        },
      },
    }

    const res = mergeManifests(local, remote, t0 + 100)
    expect(res.merged.entries['/sub']).toMatchObject({ type: 'dir', updatedAt: t0 + 51 })
    const second = mergeManifests(res.merged, res.merged, t0 + 100)
    expect(second.remoteDirty).toBe(false)
    expect(second.toApplyLocally).toEqual([])
    const replay = mergeManifests(local, res.merged, t0 + 100)
    expect(replay.merged.entries['/sub']).toMatchObject({ type: 'dir', updatedAt: t0 + 51 })
    expect(replay.remoteDirty).toBe(false)
  })

  it('keeps the mode of the directory one side still had when a newer child brings it back', () => {
    const edited: PersistedManifest = {
      v: 1,
      updatedAt: 300,
      entries: {
        '/.ssh': { type: 'dir', mode: 0o700, mtimeMs: 100, updatedAt: 100 },
        '/.ssh/known_hosts': {
          type: 'file',
          mode: 0o600,
          size: 4,
          mtimeMs: 300,
          updatedAt: 300,
          sha256: 'kh',
          blobKey: 'sh/blobs/kh',
        },
      },
    }
    const removed: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      entries: {
        '/.ssh': { type: 'deleted', deletedAt: 200 },
        '/.ssh/known_hosts': { type: 'deleted', deletedAt: 200 },
      },
    }

    for (const res of [mergeManifests(edited, removed, 400), mergeManifests(removed, edited, 400)]) {
      expect(res.merged.entries['/.ssh']).toMatchObject({ type: 'dir', mode: 0o700, updatedAt: 300 })
    }
  })
})
