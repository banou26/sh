#!/usr/bin/env node
/**
 * Generates @banou/sh PNG app icons (public/icons/) and fkn.app store WebP assets (store/).
 *
 *   npm run store-art
 *   npm run store-art -- --only icons
 *   npm run store-art -- --only shots
 *   npm run store-art -- --only art
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium } from 'playwright'

const ROOT = resolve(import.meta.dirname, '..')
const STORE = join(ROOT, 'store')
const ICONS = join(ROOT, 'public/icons')
const MAX_BYTES = 1_048_576
const PARTS = ['icons', 'shots', 'art']

const at = process.argv.indexOf('--only')
const only = at === -1 ? undefined : process.argv[at + 1]
if (only !== undefined && !PARTS.includes(only)) {
  throw new Error(`--only takes one of ${PARTS.join(', ')}`)
}
const wants = (part) => only === undefined || only === part

/** Strips Chromium's VP8X/ALPH/ICCP chunks down to a single opaque still VP8 frame verified by tests/store-listing.test.ts. */
const simpleWebp = (bytes) => {
  const chunks = new Map()
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const size = bytes.readUInt32LE(offset + 4)
    chunks.set(bytes.toString('latin1', offset, offset + 4), bytes.subarray(offset, offset + 8 + size + (size % 2)))
    offset += 8 + size + (size % 2)
  }
  const frame = chunks.get('VP8 ')
  if (!frame || chunks.has('ALPH') || chunks.has('ANIM')) {
    throw new Error(`not a still lossy opaque WebP: ${[...chunks.keys()].join(', ')}`)
  }
  const head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1')
  head.writeUInt32LE(4 + frame.length, 4)
  return Buffer.concat([head, frame])
}

/** Encodes a PNG buffer as an opaque still lossy WebP within the 1 MiB store cap. */
const toWebp = async (page, png, outPath) => {
  for (const quality of [0.86, 0.78, 0.7, 0.6]) {
    const base64 = await page.evaluate(
      async ([pngBase64, q]) => {
        const res = await fetch(`data:image/png;base64,${pngBase64}`)
        const bitmap = await createImageBitmap(await res.blob())
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d', { alpha: false })
        ctx.fillStyle = '#0d1014'
        ctx.fillRect(0, 0, bitmap.width, bitmap.height)
        ctx.drawImage(bitmap, 0, 0)
        const buf = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality: q })).arrayBuffer())
        let binary = ''
        for (let i = 0; i < buf.length; i += 0x8000) {
          binary += String.fromCharCode(...buf.subarray(i, i + 0x8000))
        }
        return btoa(binary)
      },
      [png.toString('base64'), quality],
    )
    const bytes = simpleWebp(Buffer.from(base64, 'base64'))
    if (bytes.length <= MAX_BYTES) {
      writeFileSync(outPath, bytes)
      console.log(`${outPath.slice(ROOT.length + 1)}: ${bytes.length} bytes at quality ${quality}`)
      return
    }
  }
  throw new Error(`${outPath} is over ${MAX_BYTES} bytes even at quality 0.6`)
}

const getFreePort = () =>
  new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })

const startPreview = async () => {
  if (!existsSync(join(ROOT, 'build/index.html'))) {
    const res = spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
    if (res.status !== 0) throw new Error('npm run build failed')
  }
  const port = await getFreePort()
  const viteBin = join(ROOT, 'node_modules/vite/bin/vite.js')
  const proc = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`vite preview exited early with code ${proc.exitCode}`)
    try {
      const res = await fetch(baseUrl)
      if (res.ok) return { baseUrl, proc }
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  proc.kill('SIGTERM')
  throw new Error('vite preview failed to start within 15s')
}

const waitForPrompt = async (page, marker) => {
  await page.waitForFunction(
    (expected) => {
      const canvas = document.querySelector('#terminal canvas')
      const transcript = window.__shSpike?.getPtyTranscript?.() ?? ''
      const clean = transcript
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .trimEnd()
      const ready = Boolean(canvas && canvas.width > 0 && canvas.height > 0 && /[⇒$#]$/.test(clean))
      return ready && (!expected || clean.includes(expected))
    },
    marker,
    { timeout: 25_000 },
  )
  await new Promise((r) => setTimeout(r, 350))
}

const runInTerminal = async (page, command, expectedText) => {
  await page.evaluate(() => window.__shSpike.clearPtyTranscript())
  await page.evaluate((input) => window.__shSpike.writeInput(input), `${command}\r`)
  await waitForPrompt(page, expectedText)
}

const icons = async (browser) => {
  mkdirSync(ICONS, { recursive: true })
  const svg = readFileSync(join(ROOT, 'public/sh.svg')).toString('base64')
  for (const size of [192, 512]) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}img{display:block;width:${size}px;height:${size}px}</style><img src="data:image/svg+xml;base64,${svg}">`,
    )
    await page.locator('img').evaluate((image) => image.decode())
    await page.screenshot({ path: join(ICONS, `sh-${size}.png`), omitBackground: true })
    await page.close()
    console.log(`public/icons/sh-${size}.png`)
  }
}

const hideBrokerPill = async (page) => {
  await page.addStyleTag({
    content: 'iframe[src^="https://fkn.app/"] { opacity: 0 !important; pointer-events: none !important; }',
  })
}

const shots = async (browser, encoder) => {
  const { baseUrl, proc } = await startPreview()
  try {
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    await desktop.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    await hideBrokerPill(desktop)
    await desktop.waitForFunction(() => Boolean(window.__shSpike), null, { timeout: 20_000 })
    await desktop.evaluate(() => window.__shSpike.waitForReady())
    await waitForPrompt(desktop, 'Drop files or folders')

    await runInTerminal(
      desktop,
      'uname -a && id && cat /etc/os-release && df -h / /home/user/files',
      '/home/user/files',
    )
    await toWebp(encoder, await desktop.screenshot(), join(STORE, 'shell.webp'))

    await runInTerminal(
      desktop,
      'clear && ping -c 3 -W 2 10.0.2.2 && traceroute -n -m 3 -w 1 10.0.2.2 && nslookup -type=TXT example.com && wget -qO- http://example.com',
      'Example Domain',
    )
    await toWebp(encoder, await desktop.screenshot(), join(STORE, 'network.webp'))

    await desktop.evaluate(() =>
      window.__shSpike.writeHostFile('/notes.txt', 'hello from /home/user/files\nSynced over 9p + FKN WebVPN.\n'),
    )
    await runInTerminal(desktop, 'clear && ls -la ~/files && help fsaa && help download', 'download <path>')
    await toWebp(encoder, await desktop.screenshot(), join(STORE, 'files.webp'))
    await desktop.close()

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 })
    await phone.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    await hideBrokerPill(phone)
    await phone.waitForFunction(() => Boolean(window.__shSpike), null, { timeout: 20_000 })
    await phone.evaluate(() => window.__shSpike.waitForReady())
    await waitForPrompt(phone, 'Drop files or folders')
    await runInTerminal(phone, 'uname -sr && id', 'uid=1000(user)')
    await toWebp(encoder, await phone.screenshot(), join(STORE, 'phone.webp'))
    await phone.close()
  } finally {
    proc.kill('SIGTERM')
  }
}

const art = async (browser, encoder) => {
  const shotFiles = ['files.webp', 'shell.webp', 'network.webp'].map((name) => join(STORE, name))
  for (const file of shotFiles) {
    if (!existsSync(file)) {
      throw new Error(`missing ${file}; run npm run store-art -- --only shots first`)
    }
  }
  const shotData = shotFiles.map((file) => `data:image/webp;base64,${readFileSync(file).toString('base64')}`)
  const url = pathToFileURL(join(ROOT, 'scripts/store-art/art.html'))
  for (const [format, width, height, imgs] of [
    ['background', 3840, 1240, shotData],
    ['cover', 600, 900, [shotData[1]]],
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
    await page.goto(`${url.href}?format=${format}`)
    await page.evaluate((list) => window.compose(list), imgs)
    await toWebp(encoder, await page.screenshot(), join(STORE, `${format}.webp`))
    await page.close()
  }
}

const browser = await chromium.launch({ headless: true, args: ['--mute-audio'] })
try {
  mkdirSync(STORE, { recursive: true })
  const encoder = await browser.newPage()
  if (wants('icons')) await icons(browser)
  if (wants('shots')) await shots(browser, encoder)
  if (wants('art')) await art(browser, encoder)
  await encoder.close()
} finally {
  await browser.close()
}
