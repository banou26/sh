import type { ExecOptions, ExecResult, MemoryFsChange, SupportReport } from 'unkernel/web'
import type { FsaaRpcOp } from './fsaa-fs.ts'
import type { PersistedManifest } from './manifest.ts'
import type { IpTunnelStatus } from './net-stack.ts'

export type { IpTunnelStatus, FsaaRpcOp }

export interface FsEntryInfo {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink'
  size: number
  mode: number
  mtimeMs: number
  target?: string
}

export interface BootTimings {
  compileMs: number | null
  kernelReadyMs: number
  spawnedMs: number
  firstOutputMs: number | null
  memoryMiB: number
  cpus: number
  jit: boolean
}

export interface FlushResult {
  manifest: PersistedManifest
  revision: number
}

export interface RemoteFilePayload {
  path: string
  data: Uint8Array
}

export type WorkerToMain =
  | { type: 'boot:progress'; stage: string }
  | { type: 'boot:ready'; timings: BootTimings; support: SupportReport }
  | { type: 'boot:unsupported'; problems: string[]; report: SupportReport }
  | { type: 'boot:error'; message: string }
  | { type: 'pty:output'; data: Uint8Array }
  | { type: 'pty:first-output'; ms: number }
  | { type: 'pty:exit'; summary: string }
  | { type: 'fs:changed'; change: MemoryFsChange }
  | { type: 'fs:persisted'; revision: number }
  | { type: 'log'; message: string }
  | { type: 'rpc:result'; id: number; ok: true; result: unknown }
  | { type: 'rpc:result'; id: number; ok: false; error: string }
  | { type: 'host:download'; reqId: number; filename: string; data: Uint8Array<ArrayBuffer>; mimeType: string }
  | { type: 'host:fsaa-pick'; reqId: number; mountPath: string; readOnly: boolean }
  | { type: 'host:fsaa-cancel'; mountPath: string }
  | { type: 'host:fsaa-release'; mountId: number }
  | { type: 'host:fsaa-rpc'; reqId: number; mountId: number; op: FsaaRpcOp }

export type StringExecOptions = ExecOptions & { encoding?: 'utf8' }

export type RpcRequest =
  | { type: 'rpc'; id: number; method: 'fs:list'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:read'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:write'; path: string; data: Uint8Array; mode?: number }
  | { type: 'rpc'; id: number; method: 'fs:mkdir'; path: string; mode?: number }
  | { type: 'rpc'; id: number; method: 'fs:rm'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:rename'; from: string; to: string }
  | { type: 'rpc'; id: number; method: 'fs:chmod'; path: string; mode: number }
  | { type: 'rpc'; id: number; method: 'fs:flush' }
  | { type: 'rpc'; id: number; method: 'fs:applyRemote'; merged: PersistedManifest; files: RemoteFilePayload[] }
  | { type: 'rpc'; id: number; method: 'fs:replaceRemote'; manifest: PersistedManifest; files: RemoteFilePayload[] }
  | { type: 'rpc'; id: number; method: 'net:ready' }
  | { type: 'rpc'; id: number; method: 'net:status' }
  | { type: 'rpc'; id: number; method: 'exec'; cmd: string; args?: string[]; opts?: StringExecOptions }
  | { type: 'rpc'; id: number; method: 'shutdown' }

export type RpcRequestPayload = RpcRequest extends infer T
  ? T extends RpcRequest
    ? Omit<T, 'type' | 'id'>
    : never
  : never

export type MainToWorker =
  | { type: 'boot'; cols: number; rows: number }
  | { type: 'pty:input'; data: string | Uint8Array }
  | { type: 'pty:resize'; cols: number; rows: number }
  | { type: 'net:account-changed'; signedIn: boolean }
  | { type: 'host:response'; reqId: number; ok: true; result: unknown }
  | { type: 'host:response'; reqId: number; ok: false; error: string; code?: string }
  | RpcRequest

export type ExecStringResult = ExecResult<string>
