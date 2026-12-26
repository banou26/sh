import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createKernel, type KernelInstance } from 'unkernel/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { patchUnkernelWasmBytes } from '../scripts/unkernel-patch.mjs'
import { PageFolderFs } from '../src/page-folder.ts'

const ROOT = resolve(import.meta.dirname, '..')
const ALPINE_PATH = joinPath(ROOT, 'public/distros/alpine.erofs')
const WASM_PATH = joinPath(ROOT, 'node_modules/unkernel/dist/unkernel.wasm')

function joinPath(a: string, b: string): string {
  return `${a}/${b}`
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeLines(count: number, prefix: string): string {
  const out: string[] = []
  for (let i = 1; i <= count; i++) {
    out.push(`${prefix}-${String(i).padStart(4, '0')}-padding-text-to-cross-page-boundaries`)
  }
  return `${out.join('\n')}\n`
}

function hostReplace(folder: PageFolderFs, path: string, content: string): void {
  const cur = folder.walk().find((e) => e.path === path)
  const ok = folder.write(path, enc.encode(content), cur?.stamp)
  expect(ok).toBe(true)
}

function hostDelete(folder: PageFolderFs, path: string): void {
  const cur = folder.walk().find((e) => e.path === path)
  expect(cur).toBeDefined()
  expect(folder.removeEntry(path, cur!.stamp)).toBe(true)
}

describe('unkernel 9p patches (APP-2265, APP-2266, APP-2330)', () => {
  it('patches unkernel.wasm idempotently into valid wasm with metatimeout=0x0a', () => {
    const raw = readFileSync(WASM_PATH)
    const once = patchUnkernelWasmBytes(raw)
    const twice = patchUnkernelWasmBytes(once)
    expect(WebAssembly.validate(once)).toBe(true)
    expect(Buffer.compare(once, twice)).toBe(0)
    const buf = Buffer.from(once)
    expect(buf.includes('metatimeout=1000')).toBe(false)
    expect(buf.includes('metatimeout=0x0a')).toBe(true)
  })

  const hasAlpine = existsSync(ALPINE_PATH)

  describe.skipIf(!hasAlpine)('real Linux 9p behavior', () => {
    let guestChanges = 0
    const pageFolder = new PageFolderFs({
      onGuestChange: () => {
        guestChanges++
      },
    })
    let kernel: KernelInstance

    beforeAll(async () => {
      const patchedWasm = patchUnkernelWasmBytes(readFileSync(WASM_PATH))
      kernel = await createKernel({
        kernel: patchedWasm,
        distro: ALPINE_PATH,
        memoryMiB: 256,
        mounts: {
          '/home/user/pages': pageFolder,
        },
      })
    }, 60_000)

    afterAll(async () => {
      await kernel?.stop({ code: 0, reason: 'test-end' })
    })

    it('avoids NUL bytes on O_APPEND across page boundaries (APP-2265)', async () => {
      const base = makeLines(200, 'base')
      expect(base.length).toBeGreaterThan(8192)
      hostReplace(pageFolder, '/append.txt', base)

      const res = await kernel.exec(
        '/bin/sh',
        [
          '-c',
          [
            'set -e',
            'f=/home/user/pages/append.txt',
            'cat "$f" > /dev/null',
            'printf "tail-one\\n" >> "$f"',
            'printf "tail-two\\n" >> "$f"',
            'cp "$f" /tmp/append-copy.txt',
            'sed -i "s/tail-one/tail-edited/" "$f"',
            'zeros=$(tr -dc "\\000" < "$f" | wc -c)',
            'echo "zeros=$zeros"',
            'tail -n 3 "$f"',
          ].join('\n'),
        ],
        { encoding: 'utf8' },
      )
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('zeros=0')
      expect(res.stdout).toContain('tail-edited')
      expect(res.stdout).toContain('tail-two')
      const live = dec.decode(pageFolder.read('/append.txt'))
      expect(live.includes('\0')).toBe(false)
      expect(live.endsWith('tail-edited\ntail-two\n')).toBe(true)
    }, 60_000)

    it('reads host-extended and shrunk files with zero NUL bytes and no ENODATA (APP-2265)', async () => {
      const steps = [2, 400, 900, 200, 1000]
      for (const n of steps) {
        const content = makeLines(n, `step-${n}`)
        hostReplace(pageFolder, '/grow.txt', content)
        const res = await kernel.exec(
          '/bin/sh',
          [
            '-c',
            [
              'set -e',
              'f=/home/user/pages/grow.txt',
              'zeros=$(tr -dc "\\000" < "$f" | wc -c)',
              'lines=$(wc -l < "$f")',
              'last=$(tail -n 1 "$f")',
              'echo "$zeros|$lines|$last"',
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        )
        expect(res.exitCode).toBe(0)
        const [zeros, lines, last] = res.stdout.trim().split('|')
        expect(zeros).toBe('0')
        expect(Number(lines)).toBe(n)
        expect(last).toContain(`step-${n}-${String(n).padStart(4, '0')}`)
      }
    }, 60_000)

    it('sees host-side file creation and removal quickly via metatimeout=0x0a (APP-2266)', async () => {
      // Populate negative dentry while file is missing.
      const miss = await kernel.exec('/bin/sh', ['-c', 'test -e /home/user/pages/fast.txt && echo YES || echo NO'], {
        encoding: 'utf8',
      })
      expect(miss.stdout.trim()).toBe('NO')

      hostReplace(pageFolder, '/fast.txt', 'now-here\n')
      await new Promise((r) => setTimeout(r, 40))
      const seen = await kernel.exec('/bin/sh', ['-c', 'cat /home/user/pages/fast.txt'], { encoding: 'utf8' })
      expect(seen.exitCode).toBe(0)
      expect(seen.stdout.trim()).toBe('now-here')

      hostDelete(pageFolder, '/fast.txt')
      await new Promise((r) => setTimeout(r, 40))
      const gone = await kernel.exec('/bin/sh', ['-c', 'test -e /home/user/pages/fast.txt && echo YES || echo NO'], {
        encoding: 'utf8',
      })
      expect(gone.stdout.trim()).toBe('NO')
    }, 60_000)

    it('refreshes mtime immediately after guest writes even when guest clock lags (APP-2330)', async () => {
      const targetEpoch = Math.floor(Date.now() / 1000) - 3600
      const setClk = await kernel.exec('/bin/date', ['-u', '-s', `@${targetEpoch}`], {
        user: 'root',
        encoding: 'utf8',
      })
      expect(setClk.exitCode).toBe(0)

      for (let i = 0; i < 5; i++) {
        const res = await kernel.exec(
          '/bin/sh',
          [
            '-c',
            `set -e; f=/home/user/pages/time-${i}.txt; echo "run-${i}" > "$f"; t1=$(stat -c %Y "$f"); sleep 0.05; t2=$(stat -c %Y "$f"); echo "$t1:$t2"`,
          ],
          { encoding: 'utf8' },
        )
        expect(res.exitCode).toBe(0)
        const [t1, t2] = res.stdout.trim().split(':')
        expect(t1).toBe(t2)
      }
    }, 60_000)

    it('toggles live readOnly (EROFS) and allows host writes while read-only', async () => {
      pageFolder.setReadOnly(true)
      const beforeHostWrite = guestChanges
      const ro = await kernel.exec('/bin/sh', ['-c', 'echo nope > /home/user/pages/ro.txt'], { encoding: 'utf8' })
      expect(ro.exitCode).not.toBe(0)
      expect(ro.stderr.toLowerCase()).toContain('read-only')

      hostReplace(pageFolder, '/ro.txt', 'from-host\n')
      expect(guestChanges).toBe(beforeHostWrite)
      await new Promise((r) => setTimeout(r, 25))
      const rd = await kernel.exec('/bin/cat', ['/home/user/pages/ro.txt'], { encoding: 'utf8' })
      expect(rd.exitCode).toBe(0)
      expect(rd.stdout).toBe('from-host\n')

      pageFolder.setReadOnly(false)
      const rw = await kernel.exec('/bin/sh', ['-c', 'echo ok > /home/user/pages/rw.txt'], { encoding: 'utf8' })
      expect(rw.exitCode).toBe(0)
      expect(dec.decode(pageFolder.read('/rw.txt'))).toBe('ok\n')
      expect(guestChanges).toBeGreaterThan(beforeHostWrite)
    }, 60_000)

    it('refuses removeEntry while Linux holds a file open for writing', async () => {
      hostReplace(pageFolder, '/open.md', 'start\n')
      await new Promise((r) => setTimeout(r, 25))

      const proc = kernel.exec(
        '/bin/sh',
        [
          '-c',
          'exec 3>>/home/user/pages/open.md; : > /home/user/pages/ready.flag; while [ -e /home/user/pages/ready.flag ]; do sleep 0.02; done; printf "done\\n" >&3; exec 3>&-',
        ],
        { encoding: 'utf8' },
      )
      await vi.waitFor(
        () => {
          expect(pageFolder.walk().some((e) => e.path === '/ready.flag')).toBe(true)
        },
        { timeout: 10_000, interval: 10 },
      )
      const liveStamp = pageFolder.walk().find((e) => e.path === '/open.md')!.stamp
      expect(pageFolder.removeEntry('/open.md', liveStamp)).toBe(false)
      const flag = pageFolder.walk().find((e) => e.path === '/ready.flag')!
      expect(pageFolder.removeEntry('/ready.flag', flag.stamp)).toBe(true)
      const out = await proc
      expect(out.exitCode).toBe(0)
      expect(dec.decode(pageFolder.read('/open.md'))).toContain('done\n')
      await new Promise((r) => setTimeout(r, 25))
      const finalStamp = pageFolder.walk().find((e) => e.path === '/open.md')!.stamp
      expect(pageFolder.removeEntry('/open.md', finalStamp)).toBe(true)
    }, 60_000)
  })
})
