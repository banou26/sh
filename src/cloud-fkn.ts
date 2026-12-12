import * as account from '@fkn/lib/account'
import { apiWithin } from '@fkn/lib/api'
import * as cloudFs from '@fkn/lib/cloud/fs'

import { parseManifestBytes, type CloudStoragePort } from './cloud-sync.ts'
import { CLOUD_BLOB_PREFIX, type PersistedManifest } from './manifest.ts'

const CLOUD_MANIFEST_PATH = 'sh/meta.json'

export const createFknCloudPort = (): CloudStoragePort => ({
  cloudAvailability: () => cloudFs.availability(),
  accountInfo: async () => {
    await apiWithin('account info')
    const info = await account.info()
    return info ? { name: info.name } : null
  },
  login: () => account.login(),
  logout: () => account.logout(),
  onAccountChange: (cb) => account.onChange(cb),
  readManifest: async () => {
    try {
      const { data, updatedAt } = await cloudFs.readFileSealed(CLOUD_MANIFEST_PATH)
      return { manifest: parseManifestBytes(data), stamp: updatedAt }
    } catch (err) {
      if (cloudFs.isNotFound(err)) return { manifest: null, stamp: null }
      throw err
    }
  },
  writeManifest: async (manifest: PersistedManifest, stamp: string | null) => {
    const data = JSON.stringify(manifest)
    try {
      await cloudFs.promises.writeFile(CLOUD_MANIFEST_PATH, data, {
        contentType: 'application/json',
        ifUpdatedAt: stamp,
      })
    } catch (err) {
      // An fkn.app older than conditional writes sends nothing, and its reads answer no stamp.
      if (!(err instanceof cloudFs.StorageConditionUnsupportedError)) throw err
      await cloudFs.promises.writeFile(CLOUD_MANIFEST_PATH, data, { contentType: 'application/json' })
    }
  },
  readFile: async (blobKey: string) => {
    try {
      const { data } = await cloudFs.readFileSealed(blobKey)
      return data
    } catch (err) {
      if (cloudFs.isNotFound(err)) return null
      throw err
    }
  },
  writeFile: async (blobKey: string, data: Uint8Array) => {
    await cloudFs.promises.writeFile(blobKey, data, { contentType: 'application/octet-stream' })
  },
  listBlobs: async () =>
    (await cloudFs.list())
      .filter((entry) => entry.path.startsWith(CLOUD_BLOB_PREFIX))
      .map((entry) => ({ blobKey: entry.path, stamp: entry.updatedAt })),
  removeFile: (blobKey: string, stamp: string) => cloudFs.promises.unlink(blobKey, { ifUpdatedAt: stamp }),
  unlock: () => cloudFs.unlock(),
})
