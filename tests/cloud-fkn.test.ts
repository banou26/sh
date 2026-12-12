import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PersistedManifest } from '../src/manifest.ts'

const cloudFs = vi.hoisted(() => ({
  StorageConditionUnsupportedError: class extends Error {
    code = 'FKN_STORAGE_CONDITION_UNSUPPORTED'
  },
  isNotFound: (err: unknown) => (err as { code?: string } | null)?.code === 'FKN_STORAGE_NOT_FOUND',
  readFileSealed: vi.fn(),
  list: vi.fn(),
  promises: { writeFile: vi.fn(), unlink: vi.fn() },
}))

vi.mock('@fkn/lib/cloud/fs', () => cloudFs)
vi.mock('@fkn/lib/account', () => ({}))
vi.mock('@fkn/lib/api', () => ({ apiWithin: vi.fn() }))

const { createFknCloudPort } = await import('../src/cloud-fkn.ts')

const manifest: PersistedManifest = { v: 1, updatedAt: 1, workspaceId: 'ws', entries: {} }

describe('createFknCloudPort manifest', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes sh/meta.json only over the version it read, or only while there is none', async () => {
    const port = createFknCloudPort()
    cloudFs.readFileSealed.mockResolvedValueOnce({
      data: new TextEncoder().encode(JSON.stringify(manifest)),
      sealedAt: null,
      updatedAt: 'stamp-7',
    })
    const read = await port.readManifest()
    expect(read).toEqual({ manifest, stamp: 'stamp-7' })
    await port.writeManifest(manifest, read.stamp)

    cloudFs.readFileSealed.mockRejectedValueOnce(Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' }))
    const none = await port.readManifest()
    expect(none).toEqual({ manifest: null, stamp: null })
    await port.writeManifest(manifest, none.stamp)

    expect(cloudFs.promises.writeFile.mock.calls.map((call) => call[2])).toEqual([
      { contentType: 'application/json', ifUpdatedAt: 'stamp-7' },
      { contentType: 'application/json', ifUpdatedAt: null },
    ])
  })

  it('writes without the condition only through an fkn.app too old for it', async () => {
    const port = createFknCloudPort()
    cloudFs.promises.writeFile.mockRejectedValueOnce(new cloudFs.StorageConditionUnsupportedError())
    await port.writeManifest(manifest, null)
    expect(cloudFs.promises.writeFile.mock.calls.map((call) => call[2])).toEqual([
      { contentType: 'application/json', ifUpdatedAt: null },
      { contentType: 'application/json' },
    ])

    const conflict = Object.assign(new Error('Concurrent update, retry'), { code: 'FKN_STORAGE_CONFLICT' })
    cloudFs.promises.writeFile.mockRejectedValueOnce(conflict)
    await expect(port.writeManifest(manifest, 'stamp-1')).rejects.toBe(conflict)
    expect(cloudFs.promises.writeFile).toHaveBeenCalledTimes(3)
  })
})

describe('createFknCloudPort blobs', () => {
  it('lists only blob objects and removes one only over the stamp it was listed with', async () => {
    const port = createFknCloudPort()
    cloudFs.list.mockResolvedValueOnce([
      { path: 'sh/meta.json', size: 2, contentType: 'application/json', updatedAt: 'stamp-1', encryption: null },
      { path: 'sh/blobs/a', size: 1, contentType: null, updatedAt: 'stamp-2', encryption: null },
    ])
    const blobs = await port.listBlobs()
    expect(blobs).toEqual([{ blobKey: 'sh/blobs/a', stamp: 'stamp-2' }])

    await port.removeFile(blobs[0].blobKey, blobs[0].stamp)
    expect(cloudFs.promises.unlink).toHaveBeenCalledWith('sh/blobs/a', { ifUpdatedAt: 'stamp-2' })
  })
})
