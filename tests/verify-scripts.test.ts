import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { execPath } from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))))
})

/** Starts an HTTP server on 127.0.0.1 (an ephemeral port unless `port` is given) and returns it. */
const listen = async (handler: Parameters<typeof createServer>[1], port = 0) => {
  const server = createServer(handler)
  servers.push(server)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server
}

/** A server that passes every header and Range check verify-browsers makes before it launches a browser. */
const headerStub = async () => {
  const server = await listen((req, res) => {
    const coi = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'x-frame-options': 'DENY' }
    if (req.url === '/distros/alpine.erofs') {
      res.writeHead(206, { ...coi, 'content-range': 'bytes 0-63/64', etag: '"stub"' })
      res.end(Buffer.alloc(64))
      return
    }
    res.writeHead(200, coi)
    res.end('stub')
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const runScript = (script: string, args: string[] = []) =>
  new Promise<{ code: number | null; stderr: string }>((done) => {
    const child = spawn(execPath, [join(ROOT, 'scripts', script), ...args], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => done({ code, stderr }))
  })

describe('the verify scripts', () => {
  it.each(['verify-browsers.mjs', 'verify-spike.mjs'])('%s refuses to start while another server holds its port', async (script) => {
    let hits = 0
    // When another process already holds the port, the script must refuse it all the same.
    await listen(
      (_req, res) => {
        hits++
        res.end('not vite preview')
      },
      4590,
    ).catch(() => {})

    const res = await runScript(script)

    expect(res.code).not.toBe(0)
    expect(res.stderr).toContain('EADDRINUSE')
    expect(hits).toBe(0)
  }, 60_000)
})

describe('verify-browsers', () => {
  it('fails when --browsers names an engine it does not know', async () => {
    const res = await runScript('verify-browsers.mjs', ['--url', await headerStub(), '--browsers', 'chrome'])

    expect(res.code).not.toBe(0)
    expect(res.stderr).toContain('unknown --browsers chrome')
  }, 30_000)

  it('fails when --browsers leaves no engine to run', async () => {
    const res = await runScript('verify-browsers.mjs', ['--url', await headerStub(), '--browsers', 'safari', '--no-safari'])

    expect(res.code).not.toBe(0)
    expect(res.stderr).toContain('--browsers runs no engine here')
  }, 30_000)
})

describe('verify-spike', () => {
  // A live failure needs a browser, the VM and WebVPN egress with TLS broken on purpose, so this reads the script.
  it('asserts every network probe of proof 4, HTTPS included', () => {
    const source = readFileSync(join(ROOT, 'scripts/verify-spike.mjs'), 'utf8')
    for (const probe of ['httpProbe', 'httpsProbe', 'apkInstall', 'sshKeyscan', 'sshHandshake']) {
      expect(source).toMatch(new RegExp(`assert\\(\\s*${probe}\\.`))
    }
  })
})
