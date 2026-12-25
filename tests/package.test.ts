import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { parseAst } from 'vite'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string
  version: string
  license: string
  homepage: string
  repository: { type: string; url: string }
  publishConfig: { access: string }
  keywords: string[]
  main: string
  files: string[]
  scripts: Record<string, string>
  fkn: {
    app: string
    signed: boolean
    url: string
    embed: string[]
    protocols: string[]
    network: string[]
    background: string
    cover: string
    screenshots: string[]
  }
  dependencies?: Record<string, string>
  private?: boolean
}

describe('@banou/sh npm package', () => {
  it('declares public FKN app metadata with page-view@1, embed *, and zero runtime dependencies', () => {
    expect(pkg).not.toHaveProperty('private')
    expect(pkg.name).toBe('@banou/sh')
    expect(pkg.license).toBe('MIT')
    expect(pkg.homepage).toBe('https://sh.fkn.app')
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/banou26/sh.git' })
    expect(pkg.publishConfig).toEqual({ access: 'public' })
    expect(pkg.keywords).toEqual(expect.arrayContaining(['fkn', 'fkn-type:app', 'fkn-extra:page-view@1']))
    expect(pkg.main).toBe('dist/index.js')
    expect(pkg.files).toContain('dist')
    expect(pkg.scripts['build:package']).toBe('node scripts/build-package.mjs')
    expect(pkg.scripts.prepack).toBe('npm run build:package && node scripts/check-package.mjs')
    expect(pkg.fkn).toMatchObject({
      app: 'fkn:app:1ch3kkqo3mzjevkmrmvszflllyhmvgupsaezpyafnosvn5meprgba',
      signed: true,
      url: 'https://sh.fkn.app/',
      embed: ['*'],
      protocols: ['page-view@1'],
      network: ['<all_urls>'],
    })
    expect(pkg).not.toHaveProperty('dependencies')
  })

  it('builds dist/ with chunked patched kernel/distro, self-contained index.js/vm.worker.js, and passes check-package.mjs', () => {
    if (!existsSync(join(ROOT, 'public/distros/alpine.erofs'))) {
      return
    }
    execFileSync('node', [join(ROOT, 'scripts/build-package.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    const out = execFileSync('node', [join(ROOT, 'scripts/check-package.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(out.trim()).toMatch(new RegExp(`^@banou/sh@${pkg.version.replace(/\./g, '\\.')}: \\d+ files ok$`))

    const assets = readdirSync(join(ROOT, 'dist/assets')).sort()
    const kernelChunks = assets.filter((f) => /^kernel-\d+\.bin$/.test(f))
    const alpineChunks = assets.filter((f) => /^alpine-\d+\.bin$/.test(f))
    expect(kernelChunks.length).toBeGreaterThan(0)
    expect(alpineChunks.length).toBeGreaterThan(0)
    for (const f of [...kernelChunks, ...alpineChunks]) {
      expect(statSync(join(ROOT, 'dist/assets', f)).size).toBeLessThanOrEqual(1024 * 1024)
    }

    const kernelBuf = Buffer.concat(kernelChunks.map((f) => readFileSync(join(ROOT, 'dist/assets', f))))
    expect(WebAssembly.validate(kernelBuf)).toBe(true)
    expect(kernelBuf.includes('metatimeout=0x0a')).toBe(true)
    expect(kernelBuf.includes('metatimeout=1000')).toBe(false)

    const workerSize = statSync(join(ROOT, 'dist/vm.worker.js')).size
    expect(workerSize).toBeGreaterThan(0)
    expect(workerSize).toBeLessThan(4 * 1024 * 1024)

    const indexCode = readFileSync(join(ROOT, 'dist/index.js'), 'utf8')
    expect(indexCode).toContain('page-view@1')
    expect(indexCode).toContain('https://sh.fkn.app/')
    const moduleSyntaxTypes = new Set([
      'ImportDeclaration',
      'ExportNamedDeclaration',
      'ExportDefaultDeclaration',
      'ExportAllDeclaration',
    ])
    const indexAst = parseAst(indexCode)
    expect(indexAst.body.filter((node) => moduleSyntaxTypes.has(node.type))).toEqual([])
    const workerAst = parseAst(readFileSync(join(ROOT, 'dist/vm.worker.js'), 'utf8'))
    expect(workerAst.body.filter((node) => moduleSyntaxTypes.has(node.type))).toEqual([])
  }, 120_000)
})
