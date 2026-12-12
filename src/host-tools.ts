import type {
  CommandsOption,
  HostCommandContext,
  KernelInstance,
  Mount,
} from 'unkernel/web'

import { createRemoteFsaaFs, type FsaaRpcOp } from './fsaa-fs.ts'

export const WORKSPACE_MOUNT_PATH = '/home/user/files'

const BLOCKED_FSAA_EXACT = new Set([
  '/',
  '/bin',
  '/sbin',
  '/lib',
  '/usr',
  '/etc',
  '/run',
  '/proc',
  '/sys',
  '/dev',
])

const BLOCKED_SYS_PREFIXES = ['/proc', '/sys', '/dev'] as const

const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024

export const HELP_TOPICS = ['download', 'fsaa', 'upload', 'files', 'net', 'builtins'] as const
export type HelpTopic = (typeof HELP_TOPICS)[number]

export interface HostToolsBridge {
  downloadFile(filename: string, data: Uint8Array, mimeType: string): Promise<void>
  pickFsaaDirectory(mountPath: string, readOnly: boolean): Promise<{ mountId: number; folderName: string }>
  cancelFsaaPick(mountPath: string): Promise<void>
  releaseFsaaMount(mountId: number): Promise<void>
  fsaaRpc(mountId: number, op: FsaaRpcOp, transfer?: Transferable[]): Promise<unknown>
}

export interface HostToolsHandle {
  commands: CommandsOption
  cleanup(): Promise<void>
}

interface ActiveFsaaMount {
  mountId: number
  folderName: string
  readOnly: boolean
  mount: Mount
}

function normalizePosix(path: string): string {
  const parts = path.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  const stack: string[] = []
  for (const part of parts) {
    if (part === '..') {
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return stack.length === 0 ? '/' : `/${stack.join('/')}`
}

export function resolveGuestPath(
  inputPath: string,
  cwd: string,
  home = '/home/user',
): string {
  if (typeof inputPath !== 'string' || inputPath.length === 0 || inputPath.includes('\0')) {
    throw new Error(`Invalid path: ${JSON.stringify(inputPath)}`)
  }
  const cleanHome = normalizePosix(home.startsWith('/') ? home : `/${home}`)
  const cleanCwd = normalizePosix(cwd.startsWith('/') ? cwd : `/${cwd}`)

  let combined: string
  if (inputPath === '~') {
    combined = cleanHome
  } else if (inputPath.startsWith('~/')) {
    combined = `${cleanHome}/${inputPath.slice(2)}`
  } else if (inputPath.startsWith('/')) {
    combined = inputPath
  } else {
    combined = `${cleanCwd}/${inputPath}`
  }

  return normalizePosix(combined)
}

export function isBlockedFsaaMountPath(path: string): boolean {
  const normalized = normalizePosix(path)
  if (BLOCKED_FSAA_EXACT.has(normalized)) return true
  return BLOCKED_SYS_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}

export function isBlockedDownloadDir(path: string): boolean {
  const normalized = normalizePosix(path)
  if (normalized === '/') return true
  return BLOCKED_SYS_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

const HELP_OVERVIEW = `sh.fkn.app - in-browser Linux terminal

A real Alpine Linux (aarch64) shell running locally in your browser tab via
WebAssembly (unkernel), with FKN WebVPN networking and persistent storage.

Tools:
  help [topic]          Show this guide or a topic:
                        download | fsaa | upload | files | net | builtins
  download <path>...    Download VM files (or a folder as .tar.gz) to host
  fsaa <path> [--ro]    Mount a real host folder live via Chrome FSAA
  fsaa status|unmount   List or detach active host folder mounts
  drag & drop           Drop files or folders on tab -> /home/user/files/

Storage & shell:
  /home/user/files      Saved in browser OPFS + FKN cloud sync when signed in
  apk add <pkg> / sudo  Install Alpine packages or run as root (builtin help
                        lists ash built-ins; press Enter after exit to reboot)
`

const TOPIC_HELP: Record<HelpTopic, string> = {
  download: `download - copy files or folders out of the VM to your browser downloads

Usage:
  download <path>...

Behavior:
  - Regular files download as <filename>.
  - Directories are compressed with tar/gzip and download as <dirname>.tar.gz.
  - Relative paths and ~ resolve against your current directory and HOME.
  - Permission checks run under your current uid (use sudo if needed).
  - Refuses system pseudo-filesystems (/, /proc, /sys, /dev) as folders.
  - Maximum archive or file payload size: 128 MiB per argument.
`,
  fsaa: `fsaa - mount a real host folder into Linux via Chrome File System Access API

Usage:
  fsaa [mount] <guest-path> [--ro | --read-only] [--force]
  fsaa status | list
  fsaa unmount <guest-path> | umount <guest-path>
  fsaa stop <guest-path> | --all

Behavior:
  - Opens Chrome's native folder picker and mounts the chosen directory over 9p.
  - Reads and writes go live between Linux and your host folder on disk.
  - Creates <guest-path> automatically if it does not already exist.
  - Refuses non-empty directories unless --force is passed.
  - Refuses critical system directories (/, /etc, /usr, /proc, /sys, /dev).
  - Use a new path such as "fsaa ~/host"; /home/user/files stays OPFS-backed.
  - Requires Chromium's window.showDirectoryPicker() (HTTPS / localhost).
`,
  upload: `upload (drag and drop) - copy host files and folders into the VM

How to upload:
  - Drag one or more files or entire directories from your computer anywhere
    onto the terminal tab and drop them to upload.
  - Files land under /home/user/files/ preserving dropped directory trees.
  - Dragging does not inject keystrokes into your active terminal program, so
    you can safely upload while running vim, less, htop, or other TUIs.
  - A dropped file replaces an existing file with the same name.
  - Maximum total drop size: 128 MiB.
`,
  files: `files - persistence and browser storage layout

  - /home/user/files        Persisted locally in browser OPFS across reloads.
  - FKN cloud sync          When signed in on fkn.app, /home/user/files syncs
                            through FKN sealed cloud storage automatically.
  - fsaa mounts             Live-mapped to real host directories when active.
  - Other paths             In-memory root overlay (reset on tab reload).
`,
  net: `net - WebVPN networking inside sh.fkn.app

  - Outbound TCP/UDP/DNS    Connected through @fkn/lib WebVPN sockets.
  - IP packet tunnel        Off-link ping, traceroute, and raw IPv4 use
                            @fkn/lib/ip when signed in (idle closed after 45s).
  - ping / traceroute       Work out of the box for uid 1000 without sudo.
`,
  builtins: `builtins - BusyBox ash shell built-ins vs sh.fkn.app CLI tools

  - sh.fkn.app overrides "help" in interactive shells via a shell function
    pointing to /run/kw/bin/help so typing "help" explains download/fsaa/upload.
  - Run "builtin help" to print BusyBox ash's shell built-in list.
`,
}

export function formatHelpText(topic?: string): string {
  if (!topic) return HELP_OVERVIEW
  const normalized = topic.trim().toLowerCase()
  if (Object.hasOwn(TOPIC_HELP, normalized)) {
    return TOPIC_HELP[normalized as HelpTopic]
  }
  throw new Error(
    `Unknown help topic "${topic}". Available topics: ${HELP_TOPICS.join(', ')}`,
  )
}

async function writeStream(stream: WritableStream<Uint8Array | string>, text: string): Promise<void> {
  const writer = stream.getWriter()
  try {
    await writer.write(text)
  } finally {
    writer.releaseLock()
  }
}

async function safeWrite(
  stream: WritableStream<Uint8Array | string>,
  text: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  await writeStream(stream, text).catch(() => {})
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('Aborted'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function parentAndBase(path: string): { parent: string; base: string } {
  const idx = path.lastIndexOf('/')
  return {
    parent: idx <= 0 ? '/' : path.slice(0, idx),
    base: path.slice(idx + 1) || 'archive',
  }
}

export function createHostTools(opts: {
  getKernel: () => KernelInstance | null
  bridge: HostToolsBridge
}): HostToolsHandle {
  const fsaaMounts = new Map<string, ActiveFsaaMount>()
  const pendingMountPaths = new Set<string>()

  const releaseEntry = async (mountPath: string, entry: ActiveFsaaMount): Promise<void> => {
    fsaaMounts.delete(mountPath)
    await opts.bridge.releaseFsaaMount(entry.mountId).catch(() => {})
  }

  const unmountEntry = async (
    ctx: HostCommandContext,
    mountPath: string,
    entry: ActiveFsaaMount,
  ): Promise<boolean> => {
    try {
      await entry.mount.unmount()
    } catch (err) {
      await safeWrite(
        ctx.stderr,
        `fsaa: failed to unmount ${mountPath}: ${errorMessage(err)}\n`,
        ctx.signal,
      )
      return false
    }
    await releaseEntry(mountPath, entry)
    await safeWrite(ctx.stdout, `unmounted ${mountPath}\n`, ctx.signal)
    return true
  }

  const pruneStaleMounts = async (): Promise<void> => {
    for (const [mountPath, entry] of [...fsaaMounts.entries()]) {
      if (!entry.mount.mounted) {
        await releaseEntry(mountPath, entry)
      }
    }
  }

  const requireKernel = (): KernelInstance => {
    const kernel = opts.getKernel()
    if (!kernel) throw new Error('Kernel is not running')
    return kernel
  }

  const downloadCommand = async (ctx: HostCommandContext): Promise<number> => {
    const args: string[] = []
    let endOfFlags = false
    for (const arg of ctx.args) {
      if (!endOfFlags && (arg === '-h' || arg === '--help')) {
        await safeWrite(ctx.stdout, TOPIC_HELP.download, ctx.signal)
        return 0
      }
      if (!endOfFlags && arg === '--') {
        endOfFlags = true
        continue
      }
      if (!endOfFlags && arg.startsWith('-')) {
        await safeWrite(
          ctx.stderr,
          `download: unknown option "${arg}". Run "download --help" for usage.\n`,
          ctx.signal,
        )
        return 1
      }
      args.push(arg)
    }

    if (args.length === 0) {
      await safeWrite(ctx.stderr, 'Usage: download <path>...\n', ctx.signal)
      return 1
    }

    const kernel = requireKernel()
    const home = ctx.env.HOME || '/home/user'

    for (const rawArg of args) {
      if (ctx.signal.aborted) return 1
      let targetPath: string
      try {
        targetPath = resolveGuestPath(rawArg, ctx.cwd, home)
      } catch (err) {
        await safeWrite(ctx.stderr, `download: ${errorMessage(err)}\n`, ctx.signal)
        return 1
      }

      const inspect = await kernel.exec(
        '/bin/sh',
        [
          '-c',
          'if [ ! -e "$1" ]; then echo MISSING; elif [ ! -r "$1" ]; then echo NOPERM; elif [ -f "$1" ]; then echo FILE; elif [ -d "$1" ]; then echo DIR; cd -- "$1" && pwd -P; else echo OTHER; fi',
          '_',
          targetPath,
        ],
        {
          user: ctx.uid,
          encoding: 'utf8',
          signal: ctx.signal,
        },
      )

      const [kind] = inspect.stdout.split('\n', 1)
      if (kind === 'MISSING') {
        await safeWrite(ctx.stderr, `download: ${rawArg}: No such file or directory\n`, ctx.signal)
        return 1
      }
      if (kind === 'NOPERM') {
        await safeWrite(ctx.stderr, `download: ${rawArg}: Permission denied\n`, ctx.signal)
        return 1
      }

      if (kind === 'FILE') {
        const readRes = await kernel.exec('/bin/cat', ['--', targetPath], {
          user: ctx.uid,
          encoding: 'buffer',
          maxBuffer: MAX_DOWNLOAD_BYTES,
          signal: ctx.signal,
        })
        if (readRes.exitCode !== 0) {
          const detail = new TextDecoder().decode(readRes.stderr).trim()
          await safeWrite(
            ctx.stderr,
            `download: ${rawArg}: ${detail || `cat exited ${String(readRes.exitCode)}`}\n`,
            ctx.signal,
          )
          return 1
        }
        const { base } = parentAndBase(targetPath)
        await opts.bridge.downloadFile(base, readRes.stdout, 'application/octet-stream')
        await safeWrite(
          ctx.stdout,
          `downloaded ${base} (${formatBytes(readRes.stdout.byteLength)})\n`,
          ctx.signal,
        )
        continue
      }

      if (kind === 'DIR') {
        // The physical path: tar stores a symlink given as its top entry as the link alone.
        const dirPath = inspect.stdout.slice('DIR\n'.length, -1) || targetPath
        if (isBlockedDownloadDir(dirPath)) {
          await safeWrite(
            ctx.stderr,
            `download: refusing to archive system directory ${dirPath}\n`,
            ctx.signal,
          )
          return 1
        }
        const { parent, base } = parentAndBase(dirPath)
        const archiveRes = await kernel.exec(
          '/bin/tar',
          ['-czf', '-', '-C', parent, '--', base],
          {
            user: ctx.uid,
            encoding: 'buffer',
            maxBuffer: MAX_DOWNLOAD_BYTES,
            signal: ctx.signal,
          },
        )
        if (archiveRes.exitCode !== 0) {
          const detail = new TextDecoder().decode(archiveRes.stderr).trim()
          await safeWrite(
            ctx.stderr,
            `download: ${rawArg}: ${detail || `tar exited ${String(archiveRes.exitCode)}`}\n`,
            ctx.signal,
          )
          return 1
        }
        const filename = `${parentAndBase(targetPath).base}.tar.gz`
        await opts.bridge.downloadFile(filename, archiveRes.stdout, 'application/gzip')
        await safeWrite(
          ctx.stdout,
          `downloaded ${filename} (${formatBytes(archiveRes.stdout.byteLength)})\n`,
          ctx.signal,
        )
        continue
      }

      await safeWrite(
        ctx.stderr,
        `download: ${rawArg}: Only regular files and directories can be downloaded\n`,
        ctx.signal,
      )
      return 1
    }

    return 0
  }

  const fsaaCommand = async (ctx: HostCommandContext): Promise<number> => {
    await pruneStaleMounts()
    const kernel = requireKernel()
    const home = ctx.env.HOME || '/home/user'
    const first = ctx.args[0]

    if (first === '-h' || first === '--help') {
      await safeWrite(ctx.stdout, TOPIC_HELP.fsaa, ctx.signal)
      return 0
    }

    if (!first || first === 'status' || first === 'list') {
      if (fsaaMounts.size === 0) {
        await safeWrite(
          ctx.stdout,
          '(no folders mounted; run "fsaa <guest-path>" to link a host folder)\n',
          ctx.signal,
        )
        return 0
      }
      const lines = [...fsaaMounts.entries()].map(
        ([mountPath, entry]) =>
          `${mountPath} <-> ${entry.folderName} (${entry.readOnly ? 'ro' : 'rw'})`,
      )
      await safeWrite(ctx.stdout, `${lines.join('\n')}\n`, ctx.signal)
      return 0
    }

    if (first === 'unmount' || first === 'umount' || first === 'stop') {
      const targetArg = ctx.args[1]
      if (!targetArg) {
        await safeWrite(ctx.stderr, `Usage: fsaa ${first} <guest-path | --all>\n`, ctx.signal)
        return 1
      }
      if (targetArg === '--all') {
        if (fsaaMounts.size === 0) {
          await safeWrite(ctx.stdout, 'no active fsaa mounts\n', ctx.signal)
          return 0
        }
        let ok = true
        for (const [mountPath, entry] of [...fsaaMounts.entries()]) {
          ok = (await unmountEntry(ctx, mountPath, entry)) && ok
        }
        return ok ? 0 : 1
      }

      let targetPath: string
      try {
        targetPath = resolveGuestPath(targetArg, ctx.cwd, home)
      } catch (err) {
        await safeWrite(ctx.stderr, `fsaa: ${errorMessage(err)}\n`, ctx.signal)
        return 1
      }

      const active = fsaaMounts.get(targetPath)
      if (!active) {
        await safeWrite(ctx.stderr, `fsaa: ${targetPath} is not mounted\n`, ctx.signal)
        return 1
      }
      return (await unmountEntry(ctx, targetPath, active)) ? 0 : 1
    }

    let readOnly = false
    let force = false
    let rawPath: string | null = null
    const rawArgs = first === 'mount' ? ctx.args.slice(1) : ctx.args
    for (const arg of rawArgs) {
      if (arg === '-h' || arg === '--help') {
        await safeWrite(ctx.stdout, TOPIC_HELP.fsaa, ctx.signal)
        return 0
      }
      if (arg === '--ro' || arg === '--read-only') {
        readOnly = true
        continue
      }
      if (arg === '--force') {
        force = true
        continue
      }
      if (arg.startsWith('-')) {
        await safeWrite(
          ctx.stderr,
          `fsaa: unknown option "${arg}". Run "fsaa --help" for usage.\n`,
          ctx.signal,
        )
        return 1
      }
      if (rawPath !== null) {
        await safeWrite(ctx.stderr, 'fsaa: specify at most one guest mount path\n', ctx.signal)
        return 1
      }
      rawPath = arg
    }

    if (!rawPath) {
      await safeWrite(
        ctx.stderr,
        'Usage: fsaa [mount] <guest-path> [--ro | --read-only] [--force]\n',
        ctx.signal,
      )
      return 1
    }

    let resolvedPath: string
    try {
      resolvedPath = resolveGuestPath(rawPath, ctx.cwd, home)
    } catch (err) {
      await safeWrite(ctx.stderr, `fsaa: ${errorMessage(err)}\n`, ctx.signal)
      return 1
    }

    if (pendingMountPaths.has(resolvedPath)) {
      await safeWrite(
        ctx.stderr,
        `fsaa: ${resolvedPath} is already being mounted\n`,
        ctx.signal,
      )
      return 1
    }

    if (fsaaMounts.has(resolvedPath) || kernel.mounts.get(resolvedPath)?.mounted) {
      if (resolvedPath === WORKSPACE_MOUNT_PATH) {
        await safeWrite(
          ctx.stderr,
          `fsaa: ${WORKSPACE_MOUNT_PATH} is reserved for persistent workspace storage; mount at a new path such as "fsaa ~/host" instead\n`,
          ctx.signal,
        )
      } else {
        await safeWrite(ctx.stderr, `fsaa: ${resolvedPath} is already mounted\n`, ctx.signal)
      }
      return 1
    }

    let mountId: number | undefined
    pendingMountPaths.add(resolvedPath)
    try {
      const inspect = await kernel.exec(
        '/bin/sh',
        [
          '-c',
          'if [ ! -e "$1" ]; then echo MISSING; elif [ ! -d "$1" ]; then echo NOT_DIR; elif [ ! -r "$1" ] || [ ! -x "$1" ]; then echo NOPERM; elif [ -n "$(ls -A -- "$1" 2>/dev/null)" ]; then echo NONEMPTY_DIR; else echo EMPTY_DIR; fi; cd -- "$1" 2>/dev/null && pwd -P',
          '_',
          resolvedPath,
        ],
        { user: ctx.uid, encoding: 'utf8', signal: ctx.signal },
      )

      const [state, physicalPath] = inspect.stdout.trim().split('\n')
      const landing = physicalPath || resolvedPath
      if (isBlockedFsaaMountPath(landing)) {
        await safeWrite(ctx.stderr, `fsaa: refusing to mount over system path ${landing}\n`, ctx.signal)
        return 1
      }
      if (state === 'NOT_DIR') {
        await safeWrite(ctx.stderr, `fsaa: ${resolvedPath}: Not a directory\n`, ctx.signal)
        return 1
      }
      if (state === 'NOPERM') {
        await safeWrite(ctx.stderr, `fsaa: ${resolvedPath}: Permission denied\n`, ctx.signal)
        return 1
      }
      if (state === 'NONEMPTY_DIR' && !force) {
        await safeWrite(
          ctx.stderr,
          `fsaa: ${resolvedPath} is not empty; pass --force to mount over it\n`,
          ctx.signal,
        )
        return 1
      }

      const pick = opts.bridge.pickFsaaDirectory(resolvedPath, readOnly)
      let picked: { mountId: number; folderName: string }
      try {
        picked = await untilAborted(pick, ctx.signal)
      } catch (err) {
        if (ctx.signal.aborted) {
          void pick.then((late) => opts.bridge.releaseFsaaMount(late.mountId), () => {})
          await opts.bridge.cancelFsaaPick(resolvedPath).catch(() => {})
        }
        await safeWrite(ctx.stderr, `fsaa: ${errorMessage(err)}\n`, ctx.signal)
        return 1
      }
      mountId = picked.mountId

      let createdDir = false
      if (state === 'MISSING') {
        const mk = await kernel.exec('/bin/mkdir', ['-p', '--', resolvedPath], {
          user: ctx.uid,
          encoding: 'utf8',
          signal: ctx.signal,
        })
        if (mk.exitCode !== 0) {
          await safeWrite(
            ctx.stderr,
            `fsaa: failed to create ${resolvedPath}: ${mk.stderr.trim() || `exit ${String(mk.exitCode)}`}\n`,
            ctx.signal,
          )
          return 1
        }
        createdDir = true
      }

      const remoteFs = createRemoteFsaaFs(
        (op, transfer) => opts.bridge.fsaaRpc(picked.mountId, op, transfer),
        { readOnly },
      )

      try {
        const mount = await kernel.mount(resolvedPath, remoteFs, { readOnly })
        fsaaMounts.set(resolvedPath, {
          mountId: picked.mountId,
          folderName: picked.folderName,
          readOnly,
          mount,
        })
        await safeWrite(
          ctx.stdout,
          `mounted "${picked.folderName}" at ${resolvedPath} (${readOnly ? 'ro' : 'rw'})\n`,
          ctx.signal,
        )
        return 0
      } catch (err) {
        if (createdDir) {
          await kernel.exec('/bin/rmdir', ['--', resolvedPath], { user: ctx.uid }).catch(() => {})
        }
        await safeWrite(
          ctx.stderr,
          `fsaa: failed to mount ${resolvedPath}: ${errorMessage(err)}\n`,
          ctx.signal,
        )
        return 1
      }
    } finally {
      pendingMountPaths.delete(resolvedPath)
      if (mountId !== undefined && fsaaMounts.get(resolvedPath)?.mountId !== mountId) {
        await opts.bridge.releaseFsaaMount(mountId).catch(() => {})
      }
    }
  }

  const helpCommand = async (ctx: HostCommandContext): Promise<number> => {
    const arg = ctx.args[0]
    if (arg === '-h' || arg === '--help') {
      await safeWrite(ctx.stdout, formatHelpText(), ctx.signal)
      return 0
    }
    try {
      const text = formatHelpText(arg)
      await safeWrite(ctx.stdout, text, ctx.signal)
      return 0
    } catch (err) {
      await safeWrite(ctx.stderr, `help: ${errorMessage(err)}\n`, ctx.signal)
      return 1
    }
  }

  return {
    commands: {
      download: downloadCommand,
      fsaa: fsaaCommand,
      help: helpCommand,
    },
    async cleanup(): Promise<void> {
      pendingMountPaths.clear()
      for (const [mountPath, entry] of [...fsaaMounts.entries()]) {
        if (entry.mount.mounted) {
          await entry.mount.unmount().catch(() => {})
        }
        await releaseEntry(mountPath, entry)
      }
    },
  }
}
