import { describe, expect, it } from 'vitest'

import {
  cloudBlobKeyForPath,
  mergeManifests,
  normalizePath,
  opfsBlobName,
  TOMBSTONE_TTL_MS,
  type PersistedManifest,
} from '../src/manifest.ts'

describe('normalizePath and cloudBlobKeyForPath', () => {
  it('normalizes slashes and rejects parent traversal', () => {
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('///a/./b/')).toBe('/a/b')
    expect(() => normalizePath('/a/../b')).toThrow('Invalid path')
  })

  it('derives readable cloud keys and falls back on platform limits', async () => {
    const sshPath = '/.ssh/id_ed25519'
    expect(cloudBlobKeyForPath(sshPath, await opfsBlobName(sshPath))).toBe('sh/files/.ssh/id_ed25519')

    const nestedFkn = '/.fkn/token'
    expect(cloudBlobKeyForPath(nestedFkn, await opfsBlobName(nestedFkn))).toBe('sh/files/.fkn/token')

    const longPath = `/${'a'.repeat(950)}`
    const longHash = await opfsBlobName(longPath)
    expect(cloudBlobKeyForPath(longPath, longHash)).toBe(`sh/blobs/${longHash}`)

    const deepPath = `/${Array.from({ length: 65 }, (_, i) => `d${i}`).join('/')}`
    const deepHash = await opfsBlobName(deepPath)
    expect(cloudBlobKeyForPath(deepPath, deepHash)).toBe(`sh/blobs/${deepHash}`)

    const ctrlPath = '/bad\u0007name'
    const ctrlHash = await opfsBlobName(ctrlPath)
    expect(cloudBlobKeyForPath(ctrlPath, ctrlHash)).toBe(`sh/blobs/${ctrlHash}`)
  })
})

describe('mergeManifests', () => {
  it('resolves LWW updates, chmod without blob reupload, and symmetric ties', () => {
    const local: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      entries: {
        '/id_ed25519': {
          type: 'file',
          mode: 0o600,
          size: 32,
          mtimeMs: 100,
          updatedAt: 200,
          sha256: 'abc123',
          blobKey: 'sh/files/id_ed25519',
        },
        '/remote-newer.txt': {
          type: 'file',
          mode: 0o644,
          size: 5,
          mtimeMs: 50,
          updatedAt: 50,
          sha256: 'old',
          blobKey: 'sh/files/remote-newer.txt',
        },
      },
    }

    const remote: PersistedManifest = {
      v: 1,
      updatedAt: 150,
      entries: {
        '/id_ed25519': {
          type: 'file',
          mode: 0o644,
          size: 32,
          mtimeMs: 100,
          updatedAt: 100,
          sha256: 'abc123',
          blobKey: 'sh/files/id_ed25519',
        },
        '/remote-newer.txt': {
          type: 'file',
          mode: 0o644,
          size: 7,
          mtimeMs: 150,
          updatedAt: 150,
          sha256: 'new',
          blobKey: 'sh/files/remote-newer.txt',
        },
      },
    }

    const res = mergeManifests(local, remote, 1000)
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
          blobKey: 'sh/files/tie',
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
          blobKey: 'sh/files/tie',
        },
      },
    }
    const ab = mergeManifests(tieA, tieB, 1000)
    const ba = mergeManifests(tieB, tieA, 1000)
    expect(ab.merged.entries['/tie']).toEqual(ba.merged.entries['/tie'])
  })

  it('propagates tombstones, schedules obsolete blob cleanup, and allows later resurrection', () => {
    const local: PersistedManifest = {
      v: 1,
      updatedAt: 200,
      entries: {
        '/secret': { type: 'deleted', deletedAt: 200 },
        '/recreated': {
          type: 'file',
          mode: 0o600,
          size: 4,
          mtimeMs: 300,
          updatedAt: 300,
          sha256: 'fresh',
          blobKey: 'sh/files/recreated',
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
          blobKey: 'sh/files/secret',
        },
        '/recreated': { type: 'deleted', deletedAt: 150 },
      },
    }

    const res = mergeManifests(local, remote, 1000)
    expect(res.merged.entries['/secret']).toEqual({ type: 'deleted', deletedAt: 200 })
    expect(res.toDeleteRemoteBlobs).toEqual(['sh/files/secret'])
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
          blobKey: 'sh/files/collide',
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
          blobKey: 'sh/files/collide/child.txt',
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
          blobKey: 'sh/files/sub/new.txt',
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
})
