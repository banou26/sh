import type { ExecOptions, ExecResult, MemoryFsChange } from 'unkernel/web'

export interface FsEntryInfo {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink'
  size: number
  mode: number
  mtimeMs: number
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

export type WorkerToMain =
  | { type: 'boot:progress'; stage: string }
  | { type: 'boot:ready'; timings: BootTimings }
  | { type: 'boot:error'; message: string }
  | { type: 'pty:output'; data: Uint8Array }
  | { type: 'pty:first-output'; ms: number }
  | { type: 'pty:exit'; summary: string }
  | { type: 'fs:changed'; change: MemoryFsChange }
  | { type: 'log'; message: string }
  | { type: 'rpc:result'; id: number; ok: true; result: unknown }
  | { type: 'rpc:result'; id: number; ok: false; error: string }

export type StringExecOptions = ExecOptions & { encoding?: 'utf8' }

export type RpcRequest =
  | { type: 'rpc'; id: number; method: 'fs:list'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:read'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:write'; path: string; data: Uint8Array; mode?: number }
  | { type: 'rpc'; id: number; method: 'fs:mkdir'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:rm'; path: string }
  | { type: 'rpc'; id: number; method: 'fs:rename'; from: string; to: string }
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
  | RpcRequest

export type ExecStringResult = ExecResult<string>
