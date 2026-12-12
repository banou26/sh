import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execPath } from 'node:process'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const UNKERNEL: string = JSON.parse(readFileSync(join(ROOT, 'node_modules/unkernel/package.json'), 'utf8')).version
const REAL_IMAGE = join(ROOT, 'public/distros/alpine.erofs')

// Answers each URL with a file's bytes, 404 when the URL is not listed, and throws for a URL mapped to null.
const MOCK_FETCH = `
import { readFile } from 'node:fs/promises'
const routes = JSON.parse(process.env.MOCK_ROUTES)
globalThis.fetch = async (url) => {
  const file = routes[String(url)]
  if (file === null) throw new TypeError('fetch failed')
  if (file === undefined) return new Response(null, { status: 404 })
  return new Response(await readFile(file))
}
`

const asset = (name: string, version = UNKERNEL) =>
  `https://github.com/pithings/unkernel/releases/download/v${version}/${name}`

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A scratch repo root holding a copy of the script and a stub unkernel package of `version`. */
const scratchRoot = (version = UNKERNEL) => {
  const dir = mkdtempSync(join(tmpdir(), 'sh-fetch-distro-'))
  roots.push(dir)
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(join(ROOT, 'scripts/fetch-distro.mjs'), join(dir, 'scripts/fetch-distro.mjs'))
  mkdirSync(join(dir, 'node_modules/unkernel'), { recursive: true })
  writeFileSync(join(dir, 'node_modules/unkernel/package.json'), JSON.stringify({ version }))
  writeFileSync(join(dir, 'mock-fetch.mjs'), MOCK_FETCH)
  mkdirSync(join(dir, 'bin'))
  return dir
}

const put = (dir: string, name: string, content: string) => {
  writeFileSync(join(dir, name), content)
  return join(dir, name)
}

const releaseIndex = (dir: string, file: string, image: string) =>
  put(dir, 'distros.json', JSON.stringify({ distros: [{ name: 'alpine', file, size: readFileSync(image).length, sha256: sha256(image) }] }))

/** Puts a `gh` on the scratch PATH whose `release download --output <path>` writes `served` and exits 0. */
const fakeGh = (dir: string, served: string) =>
  writeFileSync(
    join(dir, 'bin/gh'),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  [ "$1" = --output ] && /bin/cp '${served}' "$2"\n  shift\ndone\n`,
    { mode: 0o755 },
  )

const fetchDistro = (dir: string, routes: Record<string, string | null>) =>
  spawnSync(execPath, ['--import', pathToFileURL(join(dir, 'mock-fetch.mjs')).href, join(dir, 'scripts/fetch-distro.mjs')], {
    env: { PATH: join(dir, 'bin'), MOCK_ROUTES: JSON.stringify(routes) },
    encoding: 'utf8',
  })

describe('fetch-distro', () => {
  it('refuses an image swapped on the release together with the release index', () => {
    const dir = scratchRoot()
    const swapped = put(dir, 'swapped', 'not the pinned image')
    const index = releaseIndex(dir, 'alpine.erofs', swapped)

    const res = fetchDistro(dir, { [asset('distros.json')]: index, [asset('alpine.erofs')]: swapped })

    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('alpine.erofs does not match its pin')
    expect(existsSync(join(dir, 'public/distros/alpine.erofs'))).toBe(false)
  })

  it('refuses an unkernel version the image is not pinned for, and says to update the pin', () => {
    const dir = scratchRoot('0.0.0-unpinned')
    const swapped = put(dir, 'swapped', 'not the pinned image')
    const index = releaseIndex(dir, 'alpine.erofs', swapped)

    const res = fetchDistro(dir, {
      [asset('distros.json', '0.0.0-unpinned')]: index,
      [asset('alpine.erofs', '0.0.0-unpinned')]: swapped,
    })

    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain(`alpine.erofs is pinned for unkernel ${UNKERNEL}, not 0.0.0-unpinned`)
    expect(res.stderr).toContain('update ALPINE in scripts/fetch-distro.mjs')
    expect(existsSync(join(dir, 'public/distros/alpine.erofs'))).toBe(false)
  })

  it('takes no file name from the release, so nothing lands outside public/distros', () => {
    const dir = scratchRoot()
    const payload = put(dir, 'payload', 'escaped')
    const index = releaseIndex(dir, '../../escaped.txt', payload)

    fetchDistro(dir, { [asset('distros.json')]: index, [asset('../../escaped.txt')]: payload })

    expect(existsSync(join(dir, 'escaped.txt'))).toBe(false)
  })

  it('installs the pinned image', () => {
    if (!existsSync(REAL_IMAGE)) return
    const dir = scratchRoot()

    const res = fetchDistro(dir, { [asset('alpine.erofs')]: REAL_IMAGE })

    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
    expect(readdirSync(join(dir, 'public/distros'))).toEqual(['alpine.erofs'])
    expect(sha256(join(dir, 'public/distros/alpine.erofs'))).toBe(sha256(REAL_IMAGE))
  })

  it('keeps a gh fallback download out of public/distros unless it matches the pin', () => {
    const dir = scratchRoot()
    fakeGh(dir, put(dir, 'swapped', 'TRUNCATED-PARTIAL-IMAGE'))

    const res = fetchDistro(dir, { [asset('alpine.erofs')]: null })

    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('alpine.erofs does not match its pin')
    expect(readdirSync(join(dir, 'public/distros'))).toEqual([])
  })

  it('installs the pinned image through the gh fallback', () => {
    if (!existsSync(REAL_IMAGE)) return
    const dir = scratchRoot()
    fakeGh(dir, REAL_IMAGE)

    const res = fetchDistro(dir, { [asset('alpine.erofs')]: null })

    expect(res.status).toBe(0)
    expect(readdirSync(join(dir, 'public/distros'))).toEqual(['alpine.erofs'])
    expect(sha256(join(dir, 'public/distros/alpine.erofs'))).toBe(sha256(REAL_IMAGE))
  })
})
