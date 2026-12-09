import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const MAX_BYTES = 1_048_576
const ROOT = resolve(import.meta.dirname, '..')
const rootPath = (path: string) => join(ROOT, path)

type Listing = { fkn: { background: string; cover: string; screenshots: string[] } }
const { background, cover, screenshots } = (JSON.parse(readFileSync(rootPath('package.json'), 'utf8')) as Listing).fkn
const named = [background, cover, ...screenshots]

const expectedSizeFor = (path: string): string => {
  if (path === background) return '3840x1240'
  if (path === cover) return '600x900'
  if (path === 'store/phone.webp') return '1170x2532'
  return '2880x1800'
}

/** Reads dimensions from a simple lossy opaque WebP (`RIFF...WEBPVP8 `) container. */
const webpInfo = (path: string): { bytes: number; size: string } => {
  const bytes = readFileSync(rootPath(path))
  expect(bytes.toString('latin1', 0, 4), path).toBe('RIFF')
  expect(bytes.toString('latin1', 8, 12), path).toBe('WEBP')
  expect(bytes.toString('latin1', 12, 16), `${path} must use a single VP8 frame`).toBe('VP8 ')
  expect(bytes.readUInt32LE(4) + 8, path).toBe(bytes.length)
  return {
    bytes: bytes.length,
    size: `${bytes.readUInt16LE(26) & 0x3fff}x${bytes.readUInt16LE(28) & 0x3fff}`,
  }
}

const pngSize = (path: string): string => {
  const bytes = readFileSync(path)
  expect([...bytes.subarray(0, 8)], path).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(bytes.toString('latin1', 12, 16), path).toBe('IHDR')
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`
}

describe('store listing media', () => {
  it('store/ contains exactly the images listed in package.json', () => {
    expect(readdirSync(rootPath('store')).map((name) => `store/${name}`).sort()).toEqual([...named].sort())
  })

  it.each(named)('%s is a simple still WebP with exact dimensions within 1 MiB', (path) => {
    const info = webpInfo(path)
    expect(info.size).toBe(expectedSizeFor(path))
    expect(info.bytes).toBeLessThanOrEqual(MAX_BYTES)
  })
})

describe('public/sh.webmanifest', () => {
  const manifestPath = rootPath('public/sh.webmanifest')
  const raw = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(raw) as {
    icons: Array<{ src: string; sizes: string; type: string; purpose: string }>
  }

  it('declares 192x192 PNG, 512x512 PNG, and sh.svg for any purpose', () => {
    expect(manifest.icons).toEqual([
      { src: 'icons/sh-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icons/sh-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'sh.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ])
  })

  it('resolves every icon relative to public/sh.webmanifest with matching PNG dimensions', () => {
    for (const icon of manifest.icons) {
      const target = join(dirname(manifestPath), icon.src)
      expect(existsSync(target), icon.src).toBe(true)
      if (icon.type === 'image/png') {
        expect(pngSize(target)).toBe(icon.sizes)
      }
    }
  })

  it('contains no em or en dashes', () => {
    expect(raw).not.toMatch(/[\u2013\u2014]/)
  })
})
