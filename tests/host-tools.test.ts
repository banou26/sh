import { existsSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { createKernel, type Fs, type KernelInstance } from 'unkernel/node'

import { createFsaaHandleFs, createFsaaRpcServer, type FsaaDirectoryHandle, type FsaaFileHandle, type FsaaWritable } from '../src/fsaa-fs.ts'
import { buildGuestInitScript } from '../src/guest-init.ts'
import {
  createHostTools,
  formatBytes,
  formatHelpText,
  HELP_TOPICS,
  isBlockedDownloadDir,
  isBlockedFsaaMountPath,
  resolveGuestPath,
  type HostToolsBridge,
} from '../src/host-tools.ts'

class SimpleFile implements FsaaFileHandle {
  readonly kind = 'file' as const
  name: string
  data: Uint8Array
  lastModified = Date.now()

  constructor(name: string, content = '') {
    this.name = name
    this.data = new TextEncoder().encode(content)
  }

  async getFile(): Promise<File> {
    return new File([this.data.slice()], this.name, { lastModified: this.lastModified })
  }

  async createWritable(): Promise<FsaaWritable> {
    const chunks: Uint8Array[] = []
    return {
      write: async (chunk: Uint8Array<ArrayBuffer> | string) => {
        chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk))
      },
      close: async () => {
        const len = chunks.reduce((s, c) => s + c.byteLength, 0)
        const out = new Uint8Array(len)
        let off = 0
        for (const c of chunks) {
          out.set(c, off)
          off += c.byteLength
        }
        this.data = out
        this.lastModified = Date.now()
      },
    }
  }
}

class SimpleDir implements FsaaDirectoryHandle {
  readonly kind = 'directory' as const
  name: string
  children = new Map<string, SimpleFile | SimpleDir>()

  constructor(name: string) {
    this.name = name
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsaaFileHandle> {
    const cur = this.children.get(name)
    if (cur) {
      if (cur.kind !== 'file') throw new DOMException('dir', 'TypeMismatchError')
      return cur
    }
    if (!opts?.create) throw new DOMException('missing', 'NotFoundError')
    const f = new SimpleFile(name)
    this.children.set(name, f)
    return f
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsaaDirectoryHandle> {
    const cur = this.children.get(name)
    if (cur) {
      if (cur.kind !== 'directory') throw new DOMException('file', 'TypeMismatchError')
      return cur
    }
    if (!opts?.create) throw new DOMException('missing', 'NotFoundError')
    const d = new SimpleDir(name)
    this.children.set(name, d)
    return d
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.children.delete(name)) throw new DOMException('missing', 'NotFoundError')
  }

  async *entries(): AsyncIterable<[string, FsaaFileHandle | FsaaDirectoryHandle]> {
    for (const pair of this.children.entries()) yield pair
  }
}

function makeFakeBridge(opts: {
  dir?: SimpleDir
  pickError?: Error
} = {}): {
  bridge: HostToolsBridge
  downloads: Array<{ filename: string; data: Uint8Array; mimeType: string }>
  releasedIds: number[]
  picks: string[]
} {
  const downloads: Array<{ filename: string; data: Uint8Array; mimeType: string }> = []
  const releasedIds: number[] = []
  const picks: string[] = []
  const servers = new Map<number, ReturnType<typeof createFsaaRpcServer>>()
  let nextId = 1

  const bridge: HostToolsBridge = {
    async downloadFile(filename, data, mimeType) {
      downloads.push({ filename, data: new Uint8Array(data), mimeType })
    },
    async pickFsaaDirectory(mountPath, readOnly) {
      picks.push(mountPath)
      if (opts.pickError) throw opts.pickError
      const dir = opts.dir ?? new SimpleDir('host-folder')
      const mountId = nextId++
      const fs: Fs = createFsaaHandleFs(dir, { readOnly })
      servers.set(mountId, createFsaaRpcServer(fs))
      return { mountId, folderName: dir.name }
    },
    async cancelFsaaPick() {},
    async releaseFsaaMount(mountId) {
      releasedIds.push(mountId)
      const s = servers.get(mountId)
      if (s) {
        servers.delete(mountId)
        await s.closeAll()
      }
    },
    async fsaaRpc(mountId, op) {
      const s = servers.get(mountId)
      if (!s) throw Object.assign(new Error('closed'), { code: 'ENODEV' })
      const res = await s.handle(op)
      if (!res.ok) throw Object.assign(new Error(res.error), { code: res.code })
      return res.result
    },
  }
  return { bridge, downloads, releasedIds, picks }
}

describe('host-tools helpers', () => {
  it('resolves guest paths with tilde, relative paths, and dot segments', () => {
    expect(resolveGuestPath('~/docs/a.txt', '/tmp', '/home/user')).toBe('/home/user/docs/a.txt')
    expect(resolveGuestPath('~', '/tmp', '/home/user')).toBe('/home/user')
    expect(resolveGuestPath('../foo/./bar.bin', '/home/user/work', '/home/user')).toBe('/home/user/foo/bar.bin')
    expect(resolveGuestPath('/etc/hosts', '/tmp')).toBe('/etc/hosts')
    expect(() => resolveGuestPath('', '/home/user')).toThrow()
    expect(() => resolveGuestPath('a\0b', '/home/user')).toThrow()
  })

  it('guards critical guest paths against fsaa mounts and system archive downloads', () => {
    expect(isBlockedFsaaMountPath('/')).toBe(true)
    expect(isBlockedFsaaMountPath('/etc')).toBe(true)
    expect(isBlockedFsaaMountPath('/proc/1')).toBe(true)
    expect(isBlockedFsaaMountPath('/home/user/host')).toBe(false)

    expect(isBlockedDownloadDir('/')).toBe(true)
    expect(isBlockedDownloadDir('/dev/shm')).toBe(true)
    expect(isBlockedDownloadDir('/tmp/export')).toBe(false)
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KiB')
  })

  it('formats main and topic help text without em or en dashes', () => {
    const main = formatHelpText()
    expect(main).toContain('in-browser Linux terminal')
    expect(main).toContain('WebAssembly')
    expect(main).toContain('Tools:')
    expect(main).toContain('download <path>')
    expect(main).toContain('fsaa <path>')
    expect(main).toContain('Drop files or folders')
    expect(main).toContain('builtin help')
    expect(main).not.toMatch(/[\u2013\u2014]/)

    for (const topic of HELP_TOPICS) {
      const text = formatHelpText(topic)
      expect(text.length).toBeGreaterThan(30)
      expect(text).not.toMatch(/[\u2013\u2014]/)
    }
    expect(() => formatHelpText('nonexistent')).toThrow(/Available topics/)
  })

  it('reports Object.prototype names as unknown help topics', () => {
    for (const topic of ['constructor', '__proto__', 'Constructor']) {
      expect(() => formatHelpText(topic)).toThrow(/Unknown help topic/)
    }
  })
})

describe('host-tools guest commands', () => {
  it('runs download, fsaa lifecycle, and help inside real unkernel', async () => {
    const dir = new SimpleDir('host-project')
    dir.children.set('hello.txt', new SimpleFile('hello.txt', 'from-host\n'))
    const { bridge, downloads, releasedIds } = makeFakeBridge({ dir })

    let kernel: KernelInstance | null = null
    const tools = createHostTools({
      getKernel: () => kernel,
      bridge,
    })

    kernel = await createKernel({ commands: tools.commands })
    try {
      // Single file download with spaces and relative path
      const dlFile = await kernel.exec('sh', [
        '-c',
        'mkdir -p "/tmp/work dir" && cd "/tmp/work dir" && printf "hello world\\n" > "my file.txt" && download "my file.txt"',
      ])
      expect(dlFile.exitCode).toBe(0)
      expect(dlFile.stdout).toContain('downloaded my file.txt')
      expect(downloads[0]?.filename).toBe('my file.txt')
      expect(new TextDecoder().decode(downloads[0]?.data)).toBe('hello world\n')

      // Directory download produces valid gzip tar archive
      const dlDir = await kernel.exec('download', ['/tmp/work dir'])
      expect(dlDir.exitCode).toBe(0)
      expect(dlDir.stdout).toContain('downloaded work dir.tar.gz')
      expect(downloads[1]?.filename).toBe('work dir.tar.gz')
      expect(downloads[1]?.mimeType).toBe('application/gzip')
      expect(downloads[1]?.data[0]).toBe(0x1f)
      expect(downloads[1]?.data[1]).toBe(0x8b)

      // Blocked dir and missing path fail cleanly
      const dlSys = await kernel.exec('download', ['/proc'])
      expect(dlSys.exitCode).toBe(1)
      expect(dlSys.stderr).toContain('refusing to archive')
      const dlMiss = await kernel.exec('download', ['/tmp/does-not-exist'])
      expect(dlMiss.exitCode).toBe(1)

      // Help command works (including explicit /run/kw/bin/help & unknown topic exit 1)
      const helpMain = await kernel.exec('/run/kw/bin/help', [])
      expect(helpMain.exitCode).toBe(0)
      expect(helpMain.stdout).toContain('in-browser Linux terminal')
      expect(helpMain.stdout).toContain('Tools:')
      const helpBad = await kernel.exec('/run/kw/bin/help', ['nope'])
      expect(helpBad.exitCode).toBe(1)
      expect(helpBad.stderr).toContain('Unknown help topic')

      // Mount host folder via fsaa, read & write live, inspect status, and unmount
      const m1 = await kernel.exec('fsaa', ['/mnt/host'])
      expect(m1.exitCode).toBe(0)
      expect(m1.stdout).toContain('mounted "host-project" at /mnt/host (rw)')

      const guestRead = await kernel.exec('cat', ['/mnt/host/hello.txt'])
      expect(guestRead.stdout).toBe('from-host\n')
      const guestWrite = await kernel.exec('sh', [
        '-c',
        'printf "from-vm\\n" > /mnt/host/guest.txt',
      ])
      expect(guestWrite.exitCode).toBe(0)
      expect(new TextDecoder().decode((dir.children.get('guest.txt') as SimpleFile).data)).toBe('from-vm\n')

      const st1 = await kernel.exec('fsaa', ['status'])
      expect(st1.stdout).toContain('/mnt/host <-> host-project (rw)')

      // Non-empty directory guard + --force override
      await kernel.exec('sh', ['-c', 'mkdir -p /mnt/nonempty && touch /mnt/nonempty/keep.txt'])
      const blockedNonEmpty = await kernel.exec('fsaa', ['/mnt/nonempty'])
      expect(blockedNonEmpty.exitCode).toBe(1)
      expect(blockedNonEmpty.stderr).toContain('--force')
      const forced = await kernel.exec('fsaa', ['/mnt/nonempty', '--ro', '--force'])
      expect(forced.exitCode).toBe(0)
      expect(forced.stdout).toContain('(ro)')

      const unmount1 = await kernel.exec('fsaa', ['unmount', '/mnt/host'])
      expect(unmount1.exitCode).toBe(0)
      expect(unmount1.stdout).toContain('unmounted /mnt/host')
      expect(releasedIds).toContain(1)

      await tools.cleanup()
      expect(releasedIds).toContain(2)
    } finally {
      await kernel.stop().catch(() => {})
    }
  })

  it('archives the directory a symlink points to and checks the blocklist on the target', async () => {
    const { bridge, downloads } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })

    kernel = await createKernel({ commands: tools.commands })
    try {
      const res = await kernel.exec('sh', [
        '-c',
        'mkdir -p /tmp/data && echo inside > /tmp/data/a.txt && ln -s /tmp/data /tmp/dlink && download /tmp/dlink/',
      ])
      expect(res.exitCode).toBe(0)
      expect(downloads[0]?.filename).toBe('dlink.tar.gz')
      const tar = new TextDecoder().decode(gunzipSync(downloads[0]!.data))
      expect(tar).toContain('data/a.txt')
      expect(tar).toContain('inside\n')

      const proc = await kernel.exec('sh', ['-c', 'ln -s /proc /tmp/plink && download /tmp/plink'])
      expect(proc.exitCode).toBe(1)
      expect(proc.stderr).toContain('refusing to archive system directory /proc')
      expect(downloads).toHaveLength(1)
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('cancels fsaa picker without leaving created empty directories behind', async () => {
    const { bridge } = makeFakeBridge({ pickError: new Error('Folder selection cancelled') })
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })

    kernel = await createKernel({ commands: tools.commands })
    try {
      const res = await kernel.exec('fsaa', ['/tmp/new-mount-point'])
      expect(res.exitCode).toBe(1)
      expect(res.stderr).toContain('Folder selection cancelled')
      const checkDir = await kernel.exec('test', ['-e', '/tmp/new-mount-point'])
      expect(checkDir.exitCode).not.toBe(0)
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('respects uid 1000 permissions on download and overrides ash help builtin via kw-sh-tools.sh when Alpine image is present', async () => {
    const alpinePath = 'public/distros/alpine.erofs'
    if (!existsSync(alpinePath)) return

    const { bridge, downloads } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })

    kernel = await createKernel({ distro: alpinePath, commands: tools.commands })
    try {
      await kernel.exec('/bin/sh', ['-c', buildGuestInitScript(false)], { user: 'root' })

      const helpLogin = await kernel.exec('sh', ['-lc', 'help'])
      expect(helpLogin.exitCode).toBe(0)
      expect(helpLogin.stdout).toContain('in-browser Linux terminal')
      expect(helpLogin.stdout).toContain('download <path>')
      expect(helpLogin.stdout).toContain('fsaa <path>')

      const nonInteractive = await kernel.exec('sh', ['-lc', 'echo silent-ok'])
      expect(nonInteractive.exitCode).toBe(0)
      expect(nonInteractive.stdout).toBe('silent-ok\n')

      // Interactive login PTY prints concise intro and help automatically before prompt
      const pty = await kernel.spawn(undefined, undefined, { cols: 100, rows: 30 })
      const reader = pty.output.getReader()
      const dec = new TextDecoder()
      let rawPty = ''
      const timer = setTimeout(() => {
        void pty.close()
      }, 5000)
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          rawPty += dec.decode(value, { stream: true })
          const clean = rawPty.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trimEnd()
          if (clean.endsWith('⇒')) break
        }
      } finally {
        clearTimeout(timer)
        reader.releaseLock()
        await pty.close().catch(() => {})
      }
      expect(rawPty).toContain('sh.fkn.app - in-browser Linux terminal')
      expect(rawPty).toContain('WebAssembly')
      expect(rawPty).toContain('download <path>')
      expect(rawPty).toContain('fsaa <path>')
      expect(rawPty).toContain('Drop files or folders')

      await kernel.exec('sh', ['-c', 'printf "secret" > /tmp/root-only && chmod 600 /tmp/root-only'], {
        user: 'root',
      })
      const unpriv = await kernel.exec('download', ['/tmp/root-only'], { user: 'user' })
      expect(unpriv.exitCode).toBe(1)
      expect(unpriv.stderr).toContain('Permission denied')
      expect(downloads).toHaveLength(0)

      const priv = await kernel.exec('download', ['/tmp/root-only'], { user: 'root' })
      expect(priv.exitCode).toBe(0)
      expect(downloads).toHaveLength(1)
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('rejects concurrent fsaa mount requests on the same path while picker is pending', async () => {
    let releasePick!: () => void
    const pickGate = new Promise<void>((resolve) => {
      releasePick = resolve
    })
    const { bridge: baseBridge } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    let pickCalls = 0
    const bridge: HostToolsBridge = {
      ...baseBridge,
      async pickFsaaDirectory(mountPath, readOnly) {
        pickCalls++
        await pickGate
        return baseBridge.pickFsaaDirectory(mountPath, readOnly)
      },
    }

    const tools = createHostTools({ getKernel: () => kernel, bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      const firstPromise = kernel.exec('fsaa', ['/mnt/concurrent'])
      await vi.waitFor(() => expect(pickCalls).toBe(1))
      const second = await kernel.exec('fsaa', ['/mnt/concurrent'])
      expect(second.exitCode).toBe(1)
      expect(second.stderr).toContain('is already being mounted')
      expect(pickCalls).toBe(1)

      releasePick()
      const first = await firstPromise
      expect(first.exitCode).toBe(0)
      expect(first.stdout).toContain('mounted')
    } finally {
      releasePick?.()
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('keeps a busy mount and fails when fsaa unmount --all cannot detach it', async () => {
    const dir = new SimpleDir('busy')
    dir.children.set('hello.txt', new SimpleFile('hello.txt', 'from-host\n'))
    const { bridge, releasedIds } = makeFakeBridge({ dir })
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      expect((await kernel.exec('fsaa', ['/mnt/busy'])).exitCode).toBe(0)
      const res = await kernel.exec('sh', [
        '-c',
        'cd /mnt/busy && fsaa unmount --all; echo rc=$?; cat hello.txt',
      ])
      expect(res.stderr).toContain('fsaa: failed to unmount /mnt/busy')
      expect(res.stdout).toBe('rc=1\nfrom-host\n')
      expect(releasedIds).toEqual([])
      const status = await kernel.exec('fsaa', ['status'])
      expect(status.stdout).toContain('/mnt/busy <-> busy (rw)')
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('releases the picked folder when fsaa is killed while the picker is open', async () => {
    const { bridge: baseBridge, releasedIds } = makeFakeBridge()
    let pickNow!: () => void
    const userPicks = new Promise<void>((resolve) => {
      pickNow = resolve
    })
    let pickCalls = 0
    let cancels = 0
    const bridge: HostToolsBridge = {
      ...baseBridge,
      async pickFsaaDirectory(mountPath, readOnly) {
        pickCalls++
        await userPicks
        return baseBridge.pickFsaaDirectory(mountPath, readOnly)
      },
      async cancelFsaaPick() {
        cancels++
      },
    }
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      await kernel.exec('mkdir', ['-p', '/mnt/late'])
      const killer = new AbortController()
      const run = kernel.exec('fsaa', ['/mnt/late'], { signal: killer.signal }).catch(() => null)
      await vi.waitFor(() => expect(pickCalls).toBe(1))
      killer.abort()
      await run
      await vi.waitFor(() => expect(cancels).toBe(1))
      pickNow()
      await vi.waitFor(() => expect(releasedIds).toEqual([1]))
      expect(kernel.mounts.get('/mnt/late')?.mounted).toBeFalsy()
    } finally {
      pickNow()
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('releases the picked folder when fsaa is killed while it creates the mount point', async () => {
    const { bridge, releasedIds } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    const killedMkdir = (): KernelInstance =>
      new Proxy(kernel!, {
        get(target, prop) {
          if (prop === 'exec') {
            return (file: string, ...rest: unknown[]) =>
              file === '/bin/mkdir'
                ? Promise.reject(new Error('exec() was aborted'))
                : (target.exec as (...args: unknown[]) => Promise<unknown>)(file, ...rest)
          }
          const value: unknown = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    const tools = createHostTools({ getKernel: () => (kernel ? killedMkdir() : null), bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      const res = await kernel.exec('fsaa', ['/mnt/new-point'])
      expect(res.exitCode).not.toBe(0)
      expect(releasedIds).toEqual([1])
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('prints usage for a bare fsaa mount', async () => {
    const { bridge, picks } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      const res = await kernel.exec('sh', ['-c', 'cd /tmp && fsaa mount'])
      expect(res.exitCode).toBe(1)
      expect(res.stderr).toContain('Usage: fsaa [mount] <guest-path>')
      expect(picks).toEqual([])
      expect((await kernel.exec('test', ['-e', '/tmp/mount'])).exitCode).not.toBe(0)
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })

  it('refuses to mount over a system path reached through a symlink', async () => {
    const { bridge, picks } = makeFakeBridge()
    let kernel: KernelInstance | null = null
    const tools = createHostTools({ getKernel: () => kernel, bridge })
    kernel = await createKernel({ commands: tools.commands })
    try {
      const res = await kernel.exec('sh', ['-c', 'ln -s /etc /tmp/etclink && fsaa /tmp/etclink --force'])
      expect(res.exitCode).toBe(1)
      expect(res.stderr).toContain('fsaa: refusing to mount over system path /etc')
      for (const path of ['/etc', '/proc/none']) {
        const direct = await kernel.exec('fsaa', [path, '--force'])
        expect(direct.stderr).toContain(`fsaa: refusing to mount over system path ${path}`)
      }
      expect(picks).toEqual([])
    } finally {
      await tools.cleanup()
      await kernel.stop().catch(() => {})
    }
  })
})
