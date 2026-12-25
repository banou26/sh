import type { SupportReport } from 'unkernel/web'

import type { FsaaRpcOp } from '../fsaa-fs.ts'
import type { PersistedManifest } from '../manifest.ts'
import type { PageFolderEntry } from '../page-folder.ts'
import type { FlushResult, RemoteFilePayload } from '../protocol.ts'

export type PackageWorkerToMain =
  | { type: 'boot:ready'; support: SupportReport }
  | { type: 'boot:unsupported'; problems: string[]; report: SupportReport }
  | { type: 'boot:error'; message: string }
  | { type: 'pty:output'; data: Uint8Array }
  | { type: 'pty:exit'; summary: string }
  | { type: 'fs:persisted'; revision: number }
  | { type: 'folder:changed' }
  | { type: 'log'; message: string }
  | { type: 'rpc:result'; id: number; ok: true; result: unknown }
  | { type: 'rpc:result'; id: number; ok: false; error: string }
  | { type: 'host:download'; reqId: number; filename: string; data: Uint8Array<ArrayBuffer>; mimeType: string }
  | { type: 'host:fsaa-pick'; reqId: number; mountPath: string; readOnly: boolean }
  | { type: 'host:fsaa-cancel'; mountPath: string }
  | { type: 'host:fsaa-release'; mountId: number }
  | { type: 'host:fsaa-rpc'; reqId: number; mountId: number; op: FsaaRpcOp }

export type PackageRpcRequest =
  | { type: 'rpc'; id: number; method: 'fs:flush' }
  | { type: 'rpc'; id: number; method: 'fs:read'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:applyRemote'; merged: PersistedManifest; files: RemoteFilePayload[] }
  | { type: 'rpc'; id: number; method: 'fs:replaceRemote'; manifest: PersistedManifest; files: RemoteFilePayload[] }
  | { type: 'rpc'; id: number; method: 'folder:walk' }
  | { type: 'rpc'; id: number; method: 'folder:read'; path: string }
  | { type: 'rpc'; id: number; method: 'folder:write'; path: string; data: Uint8Array; stamp?: string }
  | { type: 'rpc'; id: number; method: 'folder:remove'; path: string; stamp?: string }
  | { type: 'rpc'; id: number; method: 'shutdown' }

export type PackageRpcPayload = PackageRpcRequest extends infer T
  ? T extends PackageRpcRequest
    ? Omit<T, 'type' | 'id'>
    : never
  : never

export type MainToPackageWorker =
  | { type: 'sh:init'; folderName: string | null; readOnly: boolean }
  | {
      type: 'boot'
      kernelBytes: Uint8Array<ArrayBuffer>
      distroBytes: Uint8Array<ArrayBuffer>
      busyboxSuidApk: Uint8Array<ArrayBuffer> | null
      cols: number
      rows: number
    }
  | { type: 'pty:input'; data: string | Uint8Array }
  | { type: 'pty:resize'; cols: number; rows: number }
  | { type: 'folder:set-readonly'; readOnly: boolean }
  | { type: 'net:account-changed'; signedIn: boolean }
  | { type: 'host:response'; reqId: number; ok: true; result: unknown }
  | { type: 'host:response'; reqId: number; ok: false; error: string; code?: string }
  | PackageRpcRequest

export type { FlushResult, PageFolderEntry }
