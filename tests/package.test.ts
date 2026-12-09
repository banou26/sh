import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { build } from 'vite'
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
  scripts: Record<string, string>
  fkn: {
    app: string
    signed: boolean
    url: string
    network: string[]
    background: string
    cover: string
    screenshots: string[]
  }
  dependencies?: Record<string, string>
  private?: boolean
}

describe('@banou/sh npm package', () => {
  it('declares public FKN app metadata with zero runtime dependencies', () => {
    expect(pkg).not.toHaveProperty('private')
    expect(pkg.name).toBe('@banou/sh')
    expect(pkg.license).toBe('MIT')
    expect(pkg.homepage).toBe('https://sh.fkn.app')
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/banou26/sh.git' })
    expect(pkg.publishConfig).toEqual({ access: 'public' })
    expect(pkg.keywords).toEqual(expect.arrayContaining(['fkn', 'fkn-type:app']))
    expect(pkg.main).toBe('dist/index.js')
    expect(pkg.scripts.prepack).toBe('npm run build:package && node scripts/check-package.mjs')
    expect(pkg.fkn).toMatchObject({
      app: 'fkn:app:1ch3kkqo3mzjevkmrmvszflllyhmvgupsaezpyafnosvn5meprgba',
      signed: true,
      url: 'https://sh.fkn.app/',
      network: ['<all_urls>'],
    })
    expect(pkg).not.toHaveProperty('dependencies')
  })

  it('builds dist/index.js as one self-contained ES module and renders the launcher DOM', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'sh-package-'))
    try {
      const result = await build({
        configFile: join(ROOT, 'vite.package.config.ts'),
        logLevel: 'silent',
        build: { outDir },
      })
      const outputs = Array.isArray(result) ? result[0]!.output : 'output' in result ? result.output : []
      expect(outputs).toHaveLength(1)
      expect(outputs[0]).toMatchObject({
        type: 'chunk',
        fileName: 'index.js',
        imports: [],
        dynamicImports: [],
        exports: [],
      })
      expect(readdirSync(outDir, { recursive: true })).toEqual(['index.js'])

      const code = readFileSync(join(outDir, 'index.js'), 'utf8')
      expect(Buffer.byteLength(code, 'utf8')).toBeLessThan(4096)
      expect(code).not.toMatch(/\bimport\s*[\w${*"'`(]|\bexport\b|\bnew URL\(/)
      expect(code).not.toContain('@fkn/lib')
      expect(code).toContain('https://sh.fkn.app/')

      let headHtml = ''
      let bodyHtml = ''
      const stubDoc = {
        documentElement: { lang: '' },
        title: '',
        head: {
          insertAdjacentHTML: (_position: string, html: string) => {
            headHtml += html
          },
        },
        body: {
          insertAdjacentHTML: (_position: string, html: string) => {
            bodyHtml += html
          },
        },
      }
      new Function('document', code)(stubDoc)
      expect(stubDoc.documentElement.lang).toBe('en')
      expect(stubDoc.title).toBe('sh')
      expect(headHtml).toMatch(/^<style>[\s\S]*<\/style>$/)
      expect(bodyHtml).toContain('<svg aria-hidden="true"')
      expect(bodyHtml).toContain('<h1>sh</h1>')
      expect(bodyHtml).toContain('<a href="https://sh.fkn.app/" target="_blank" rel="noopener noreferrer">Open sh.fkn.app</a>')
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('passes check-package.mjs validation after building dist/index.js', async () => {
    await build({
      configFile: join(ROOT, 'vite.package.config.ts'),
      logLevel: 'silent',
    })
    const out = execFileSync('node', [join(ROOT, 'scripts/check-package.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(out.trim()).toBe(`@banou/sh@${pkg.version}: 14 files ok`)
  })
})
