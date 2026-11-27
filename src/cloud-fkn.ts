import * as account from '@fkn/lib/account'
import { apiWithin } from '@fkn/lib/api'
import * as cloudFs from '@fkn/lib/cloud/fs'

import { parseManifestBytes, type CloudStoragePort } from './cloud-sync.ts'
import type { PersistedManifest } from './manifest.ts'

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
      const { data } = await cloudFs.readFileSealed(CLOUD_MANIFEST_PATH)
      return parseManifestBytes(data)
    } catch (err) {
      if (cloudFs.isNotFound(err)) return null
      throw err
    }
  },
  writeManifest: async (manifest: PersistedManifest) => {
    await cloudFs.promises.writeFile(CLOUD_MANIFEST_PATH, JSON.stringify(manifest), {
      contentType: 'application/json',
    })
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
  removeFile: async (blobKey: string) => {
    try {
      await cloudFs.promises.unlink(blobKey)
    } catch (err) {
      if (cloudFs.isNotFound(err)) return
      throw err
    }
  },
  unlock: () => cloudFs.unlock(),
})
