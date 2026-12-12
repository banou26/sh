import { describe, expect, it } from 'vitest'
import { createKernel, FsError } from 'unkernel/node'

import {
  createFsaaHandleFs,
  createFsaaRpcServer,
  createRemoteFsaaFs,
  type FsaaDirectoryHandle,
  type FsaaFileHandle,
  type FsaaWritable,
} from '../src/fsaa-fs.ts'

class MemoryFakeFile implements FsaaFileHandle {
  readonly kind = 'file' as const
  name: string
  data: Uint8Array
  lastModified: number
  #parent: MemoryFakeDir
  enableMove: boolean
  failSaves = false
  saveGate: Promise<void> = Promise.resolve()

  constructor(
    name: string,
    parent: MemoryFakeDir,
    initial: Uint8Array | string = new Uint8Array(0),
    enableMove = false,
  ) {
    this.name = name
    this.#parent = parent
    this.data = typeof initial === 'string' ? new TextEncoder().encode(initial) : new Uint8Array(initial)
    this.lastModified = Date.now()
    this.enableMove = enableMove
  }

  async getFile(): Promise<File> {
    const bytes = this.data.slice()
    return new File([bytes], this.name, { lastModified: this.lastModified })
  }

  async createWritable(): Promise<FsaaWritable> {
    const chunks: Uint8Array[] = []
    return {
      write: async (chunk: Uint8Array<ArrayBuffer> | string) => {
        const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk)
        chunks.push(bytes)
      },
      close: async () => {
        await this.saveGate
        if (this.failSaves) throw new DOMException('Quota exceeded', 'QuotaExceededError')
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
        const next = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          next.set(c, off)
          off += c.byteLength
        }
        this.data = next
        this.lastModified = Date.now()
      },
      abort: async () => {
        chunks.length = 0
      },
    }
  }

  async move(dest: FsaaDirectoryHandle, newName?: string): Promise<void> {
    if (!this.enableMove) throw new Error('move disabled')
    const targetName = newName ?? this.name
    const targetDir = dest as MemoryFakeDir
    this.#parent.children.delete(this.name)
    this.name = targetName
    this.#parent = targetDir
    targetDir.children.set(targetName, this)
  }
}

class MemoryFakeDir implements FsaaDirectoryHandle {
  readonly kind = 'directory' as const
  name: string
  children = new Map<string, MemoryFakeFile | MemoryFakeDir>()

  constructor(name: string) {
    this.name = name
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsaaFileHandle> {
    const existing = this.children.get(name)
    if (existing) {
      if (existing.kind !== 'file') {
        throw new DOMException(`${name} is a directory`, 'TypeMismatchError')
      }
      return existing
    }
    if (!opts?.create) {
      throw new DOMException(`${name} not found`, 'NotFoundError')
    }
    const created = new MemoryFakeFile(name, this)
    this.children.set(name, created)
    return created
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsaaDirectoryHandle> {
    const existing = this.children.get(name)
    if (existing) {
      if (existing.kind !== 'directory') {
        throw new DOMException(`${name} is a file`, 'TypeMismatchError')
      }
      return existing
    }
    if (!opts?.create) {
      throw new DOMException(`${name} not found`, 'NotFoundError')
    }
    const created = new MemoryFakeDir(name)
    this.children.set(name, created)
    return created
  }

  async removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void> {
    const existing = this.children.get(name)
    if (!existing) {
      throw new DOMException(`${name} not found`, 'NotFoundError')
    }
    if (existing.kind === 'directory' && existing.children.size > 0 && !opts?.recursive) {
      throw new DOMException(`${name} is not empty`, 'InvalidModificationError')
    }
    this.children.delete(name)
  }

  async *entries(): AsyncIterable<[string, FsaaFileHandle | FsaaDirectoryHandle]> {
    for (const pair of this.children.entries()) {
      yield pair
    }
  }
}

async function bootWithMount(
  root: MemoryFakeDir,
  onSaveError?: (err: FsError) => void,
): Promise<Awaited<ReturnType<typeof createKernel>>> {
  const server = createFsaaRpcServer(createFsaaHandleFs(root, { onSaveError }))
  const remoteFs = createRemoteFsaaFs(async (op) => {
    const res = await server.handle(op)
    if (!res.ok) throw new FsError(res.code, res.error)
    return res.result
  })
  const vm = await createKernel()
  await vm.exec('mkdir', ['-p', '/mnt/h'])
  await vm.mount('/mnt/h', remoteFs)
  return vm
}

const hostText = (root: MemoryFakeDir, name: string): string =>
  new TextDecoder().decode((root.children.get(name) as MemoryFakeFile).data)

describe('fsaa-fs', () => {
  it('supports getattr, readdir, create, write, append, truncate, mkdir, remove, and rename', async () => {
    const root = new MemoryFakeDir('project')
    const docsDir = (await root.getDirectoryHandle('docs', { create: true })) as MemoryFakeDir
    docsDir.children.set('readme.txt', new MemoryFakeFile('readme.txt', docsDir, 'hello world'))

    const fs = createFsaaHandleFs(root)
    expect(await fs.readdir('/')).toEqual([{ name: 'docs', type: 'dir' }])
    expect((await fs.getattr('/docs/readme.txt')).size).toBe(11)

    const roFile = await fs.open('/docs/readme.txt', {
      read: true,
      write: false,
      truncate: false,
      append: false,
    })
    expect(new TextDecoder().decode(await roFile.read(6, 5))).toBe('world')
    await roFile.close?.()

    const created = await fs.create!('/note.txt', 0o644)
    await created.write!(0, new TextEncoder().encode('abc'))
    await created.close?.()

    const appFile = await fs.open('/note.txt', {
      read: true,
      write: true,
      truncate: false,
      append: true,
    })
    await appFile.write!(0, new TextEncoder().encode('def'))
    await appFile.close?.()

    const truncFile = await fs.open('/note.txt', {
      read: true,
      write: true,
      truncate: true,
      append: false,
    })
    expect((await fs.getattr('/note.txt')).size).toBe(0)
    await truncFile.write!(0, new TextEncoder().encode('xy'))
    await truncFile.fsync?.()
    await truncFile.close?.()

    const updated = new TextDecoder().decode((root.children.get('note.txt') as MemoryFakeFile).data)
    expect(updated).toBe('xy')

    await fs.setattr!('/note.txt', { mode: 0o755, mtimeMs: 12345 })
    await fs.setattr!('/note.txt', { size: 4 })
    expect((root.children.get('note.txt') as MemoryFakeFile).data).toEqual(new Uint8Array([120, 121, 0, 0]))

    await fs.mkdir!('/sub', 0o755)
    await fs.rename!('/note.txt', '/sub/renamed.txt')
    expect(root.children.has('note.txt')).toBe(false)
    const renamedHandle = await fs.open('/sub/renamed.txt', {
      read: true,
      write: false,
      truncate: false,
      append: false,
    })
    expect(new TextDecoder().decode(await renamedHandle.read(0, 2))).toBe('xy')
    await renamedHandle.close?.()

    await expect(fs.remove!('/sub', true)).rejects.toMatchObject({ code: 'ENOTEMPTY' })
    await fs.remove!('/sub/renamed.txt', false)
    await fs.remove!('/sub', true)
    expect(root.children.has('sub')).toBe(false)
  })

  it('uses native handle.move when available and rejects self-moves or invalid paths', async () => {
    const root = new MemoryFakeDir('project')
    const moveable = new MemoryFakeFile('fast.txt', root, 'fast', true)
    root.children.set('fast.txt', moveable)

    const fs = createFsaaHandleFs(root)
    await fs.mkdir!('/dst', 0o755)
    await fs.rename!('/fast.txt', '/dst/moved.txt')
    expect(root.children.has('fast.txt')).toBe(false)
    expect((root.children.get('dst') as MemoryFakeDir).children.get('moved.txt')).toBe(moveable)

    await expect(fs.rename!('/dst', '/dst/inside')).rejects.toMatchObject({ code: 'EINVAL' })
    await expect(fs.getattr('/../escape')).rejects.toMatchObject({ code: 'EINVAL' })
    await expect(fs.create!('/dst', 0o644)).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('enforces EROFS across all mutations when readOnly is true', async () => {
    const root = new MemoryFakeDir('ro')
    root.children.set('a.txt', new MemoryFakeFile('a.txt', root, 'read-only'))
    const fs = createFsaaHandleFs(root, { readOnly: true })

    expect((await fs.getattr('/a.txt')).mode).toBe(0o444)
    await expect(
      fs.open('/a.txt', { read: true, write: true, truncate: false, append: false }),
    ).rejects.toMatchObject({ code: 'EROFS' })
    await expect(fs.create!('/b.txt', 0o644)).rejects.toMatchObject({ code: 'EROFS' })
    await expect(fs.mkdir!('/dir', 0o755)).rejects.toMatchObject({ code: 'EROFS' })
    await expect(fs.remove!('/a.txt', false)).rejects.toMatchObject({ code: 'EROFS' })
    await expect(fs.rename!('/a.txt', '/b.txt')).rejects.toMatchObject({ code: 'EROFS' })
    await expect(fs.setattr!('/a.txt', { size: 1 })).rejects.toMatchObject({ code: 'EROFS' })
  })

  it('bridges worker <-> main RPC cleanly and mounts live onto unkernel', async () => {
    const root = new MemoryFakeDir('workspace')
    const hostFile = new MemoryFakeFile('from-host.txt', root, 'host-v1\n')
    root.children.set('from-host.txt', hostFile)

    const server = createFsaaRpcServer(createFsaaHandleFs(root))
    const remoteFs = createRemoteFsaaFs(async (op) => {
      const res = await server.handle(op)
      if (!res.ok) {
        throw new FsError(res.code, res.error)
      }
      return res.result
    })

    const vm = await createKernel()
    try {
      await vm.exec('mkdir', ['-p', '/mnt/host'])
      const mount = await vm.mount('/mnt/host', remoteFs)

      const r1 = await vm.exec('cat', ['/mnt/host/from-host.txt'])
      expect(r1.exitCode).toBe(0)
      expect(r1.stdout).toBe('host-v1\n')

      // Host mutation must be immediately visible because version: 0 disables stale guest caching.
      hostFile.data = new TextEncoder().encode('host-v2\n')
      hostFile.lastModified += 1000
      const r2 = await vm.exec('cat', ['/mnt/host/from-host.txt'])
      expect(r2.exitCode).toBe(0)
      expect(r2.stdout).toBe('host-v2\n')

      const w = await vm.exec('sh', [
        '-c',
        'mkdir -p /mnt/host/sub && printf "from-guest\\n" > /mnt/host/sub/out.txt && mv /mnt/host/sub/out.txt /mnt/host/out.txt',
      ])
      expect(w.exitCode).toBe(0)
      const created = root.children.get('out.txt') as MemoryFakeFile
      expect(new TextDecoder().decode(created.data)).toBe('from-guest\n')

      const missing = await vm.exec('cat', ['/mnt/host/nope.txt'])
      expect(missing.exitCode).not.toBe(0)

      await mount.unmount()
      await server.closeAll()
      expect(mount.mounted).toBe(false)
    } finally {
      await vm.stop().catch(() => {})
    }
  })

  it('shares one buffer between every open of a path', async () => {
    const root = new MemoryFakeDir('shared')
    root.children.set('t.txt', new MemoryFakeFile('t.txt', root, '0123456789\n'))
    const vm = await bootWithMount(root)
    try {
      const res = await vm.exec('sh', [
        '-c',
        [
          'cd /mnt/h',
          'exec 3>>two.txt 4>>two.txt',
          'echo a >&3',
          'echo b >&4',
          'cat two.txt',
          'exec 3>&- 4>&-',
          'exec 3>>t.txt',
          'echo x >&3',
          'truncate -s 0 t.txt',
          'exec 3>&-',
        ].join('\n'),
      ])
      expect(res.stderr).toBe('')
      expect(res.stdout).toBe('a\nb\n')
      expect(hostText(root, 'two.txt')).toBe('a\nb\n')
      expect(hostText(root, 't.txt')).toBe('')
    } finally {
      await vm.stop().catch(() => {})
    }
  })

  it('keeps a failed save, reports it, and returns it on the next write', async () => {
    const root = new MemoryFakeDir('full')
    const host = new MemoryFakeFile('f.txt', root, 'old\n')
    root.children.set('f.txt', host)
    const saveErrors: string[] = []
    const vm = await bootWithMount(root, (err) => saveErrors.push(err.code))
    try {
      host.failSaves = true
      const first = await vm.exec('sh', ['-c', 'printf "new\\n" > /mnt/h/f.txt'])
      expect(first.exitCode).toBe(0)
      expect(saveErrors).toEqual(['ENOSPC'])
      expect(hostText(root, 'f.txt')).toBe('old\n')

      const seen = await vm.exec('cat', ['/mnt/h/f.txt'])
      expect(seen.stdout).toBe('new\n')

      host.failSaves = false
      const next = await vm.exec('sh', ['-c', 'echo more >> /mnt/h/f.txt'])
      expect(next.exitCode).not.toBe(0)
      expect(next.stderr).toContain('No space left on device')
      expect(hostText(root, 'f.txt')).toBe('new\n')
    } finally {
      await vm.stop().catch(() => {})
    }
  })

  it('keeps the buffer while a save runs, even when a reader closes', async () => {
    const append = { read: true, write: true, truncate: false, append: true }
    const enc = (s: string) => new TextEncoder().encode(s)
    for (const failSave of [false, true]) {
      const root = new MemoryFakeDir('slow')
      const host = new MemoryFakeFile('f', root, 'old\n')
      root.children.set('f', host)
      const fs = createFsaaHandleFs(root)
      let release!: () => void
      host.saveGate = new Promise((resolve) => (release = resolve))
      host.failSaves = failSave

      const w1 = await fs.open('/f', append)
      await w1.write!(0, enc('A\n'))
      const reader = await fs.open('/f', { read: true, write: false, truncate: false, append: false })
      const saving = Promise.resolve(w1.close?.()).catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 0))
      await reader.close?.()
      const w2 = await fs.open('/f', append)
      expect(new TextDecoder().decode(await w2.read(0, 100))).toBe('old\nA\n')
      release()
      await saving

      if (failSave) {
        await expect(Promise.resolve().then(() => w2.write!(0, enc('B\n')))).rejects.toMatchObject({
          code: 'ENOSPC',
        })
        host.failSaves = false
      }
      await w2.write!(0, enc('B\n'))
      await w2.close?.()
      expect(hostText(root, 'f')).toBe('old\nA\nB\n')
    }
  })

  it('saves a closed writer while another writer stays open', async () => {
    const root = new MemoryFakeDir('held')
    root.children.set('notes', new MemoryFakeFile('notes', root))
    const fs = createFsaaHandleFs(root)
    const append = { read: true, write: true, truncate: false, append: true }
    const held = await fs.open('/notes', append)
    const echo = await fs.open('/notes', append)
    await echo.write!(0, new TextEncoder().encode('x\n'))
    await echo.close?.()
    expect(hostText(root, 'notes')).toBe('x\n')
    await held.close?.()
  })

  it('truncates by path through the buffer of an open writer', async () => {
    const root = new MemoryFakeDir('trunc')
    root.children.set('t.txt', new MemoryFakeFile('t.txt', root, '0123456789\n'))
    const fs = createFsaaHandleFs(root)
    const writer = await fs.open('/t.txt', { read: true, write: true, truncate: false, append: true })
    await writer.write!(0, new TextEncoder().encode('x\n'))
    await fs.setattr!('/t.txt', { size: 0 })
    await writer.close?.()
    expect(hostText(root, 't.txt')).toBe('')
  })

  it('refuses file sizes the page cannot hold', async () => {
    const root = new MemoryFakeDir('big')
    const huge = Object.assign(new MemoryFakeFile('huge.log', root), {
      getFile: async () =>
        ({ size: 2 ** 33, lastModified: 0, arrayBuffer: () => Promise.reject(new Error('loaded')) }) as unknown as File,
    })
    root.children.set('huge.log', huge)
    const fs = createFsaaHandleFs(root)

    await expect(
      fs.open('/huge.log', { read: true, write: true, truncate: false, append: true }),
    ).rejects.toMatchObject({ code: 'EFBIG' })

    const disk = await fs.create!('/disk.img', 0o644)
    await expect(Promise.resolve().then(() => disk.setattr!({ size: 2 ** 33 }))).rejects.toMatchObject({
      code: 'EFBIG',
    })
    await expect(Promise.resolve().then(() => disk.write!(2 ** 30, new Uint8Array(1)))).rejects.toMatchObject({
      code: 'EFBIG',
    })
    await disk.close?.()
    await expect(fs.setattr!('/disk.img', { size: 2 ** 33 })).rejects.toMatchObject({ code: 'EFBIG' })
    expect(hostText(root, 'disk.img')).toBe('')
  })

  it('keeps chmod for the mount so a script in the host folder runs', async () => {
    const root = new MemoryFakeDir('scripts')
    root.children.set('s.sh', new MemoryFakeFile('s.sh', root, '#!/bin/sh\necho ran\n'))
    const vm = await bootWithMount(root)
    try {
      const res = await vm.exec('sh', [
        '-c',
        [
          'cd /mnt/h',
          'chmod +x s.sh',
          './s.sh',
          'mkdir d',
          'mv s.sh d/t.sh',
          'mv d e',
          'e/t.sh',
          'chmod 600 e/t.sh',
          'stat -c %a e/t.sh',
        ].join(' && '),
      ])
      expect(res.stderr).toBe('')
      expect(res.stdout).toBe('ran\nran\n600\n')
    } finally {
      await vm.stop().catch(() => {})
    }
  })
})
