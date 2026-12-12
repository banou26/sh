import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const useXvfb = process.argv.includes('--xvfb')
const PORT = 4590
const BASE_URL = `http://127.0.0.1:${PORT}`

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`)
  }
}

async function waitForServer(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Server at ${url} did not become ready within ${timeoutMs} ms`)
}

// --strictPort only makes preview exit on a taken port, and waitForServer would then pass against whatever holds it.
await new Promise((done, fail) => {
  const probe = createServer().once('error', fail).listen(PORT, '127.0.0.1', () => probe.close(done))
})
const preview = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
})

let serverLogs = ''
preview.stdout.on('data', (d) => { serverLogs += d.toString() })
preview.stderr.on('data', (d) => { serverLogs += d.toString() })

let browser
try {
  await waitForServer(BASE_URL)

  const rangeRes = await fetch(`${BASE_URL}/distros/alpine.erofs`, {
    headers: { Range: 'bytes=0-63' },
  })
  assert(rangeRes.status === 206, `Expected 206 Partial Content for Range request, got ${rangeRes.status}`)
  const rangeHeader = rangeRes.headers.get('content-range')
  const etagHeader = rangeRes.headers.get('etag')
  const coepHeader = rangeRes.headers.get('cross-origin-embedder-policy')
  assert(rangeHeader && rangeHeader.startsWith('bytes 0-63/'), `Bad Content-Range: ${rangeHeader}`)
  assert(etagHeader && !etagHeader.startsWith('W/'), `Expected strong ETag, got ${etagHeader}`)
  assert(coepHeader === 'require-corp', `Expected COEP require-corp, got ${coepHeader}`)
  const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer())
  assert(rangeBytes.length === 64, `Expected 64 bytes, got ${rangeBytes.length}`)

  const chromeArgs = useXvfb
    ? ['--mute-audio', '--ozone-platform=x11']
    : ['--mute-audio', '--ozone-platform=headless', '--headless=new']

  const nixChrome = '/etc/profiles/per-user/banou/bin/google-chrome-stable'
  const executablePath = process.env.SH_CHROME || (existsSync(nixChrome) ? nixChrome : undefined)

  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: !useXvfb,
    args: chromeArgs,
  })

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()

  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
    console.error('[pageerror]', err.message)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text())
      console.error('[console.error]', msg.text())
    }
  })

  const navStart = Date.now()
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' })

  const isolated = await page.evaluate(() => window.crossOriginIsolated)
  assert(isolated === true, `Expected crossOriginIsolated === true, got ${isolated}`)

  await page.waitForFunction(() => Boolean(window.__shSpike), null, { timeout: 15_000 })

  const timings = await page.evaluate(async () => {
    return await window.__shSpike.waitForReady()
  })

  try {
    await page.waitForFunction(() => {
      const canvas = document.querySelector('#terminal canvas')
      const transcript = window.__shSpike.getPtyTranscript()
      const clean = transcript
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .trimEnd()
      return canvas && canvas.width > 0 && canvas.height > 0 && /[⇒$#]$/.test(clean)
    }, null, { timeout: 15_000 })
  } catch (err) {
    const diag = await page.evaluate(() => {
      const canvas = document.querySelector('#terminal canvas')
      return {
        canvas: canvas ? { width: canvas.width, height: canvas.height } : null,
        transcript: window.__shSpike.getPtyTranscript(),
        timings: window.__shSpike.getTimings(),
      }
    })
    console.error('[spike] boot prompt check failed:', JSON.stringify(diag))
    throw err
  }

  const promptSeenWallMs = Date.now() - navStart
  const initialTranscript = await page.evaluate(() => window.__shSpike.getPtyTranscript())
  console.error('[spike] booted:', JSON.stringify({ timings, promptSeenWallMs, initialTranscript }))

  // Wait for ash to finish consuming Ghostty's automatic \x1b[row;colR DSR reply.
  await new Promise((r) => setTimeout(r, 300))

  // Proof 2: Interactive PTY + resize via viewport change
  const sizeBefore = await page.evaluate(() => window.__shSpike.getTerminalSize())
  await page.click('#terminal')
  await page.evaluate(() => {
    window.__shSpike.clearPtyTranscript()
  })
  await page.keyboard.type('stty size', { delay: 15 })
  await page.keyboard.press('Enter')
  try {
    await page.waitForFunction(
      ({ cols, rows }) => window.__shSpike.getPtyTranscript().includes(`${rows} ${cols}`),
      sizeBefore,
      { timeout: 10_000 },
    )
  } catch (err) {
    const after = await page.evaluate(() => ({
      sizeBefore: window.__shSpike.getTerminalSize(),
      transcript: window.__shSpike.getPtyTranscript(),
      timings: window.__shSpike.getTimings(),
    }))
    console.error('[spike] stty size before failed:', JSON.stringify(after))
    throw err
  }

  await page.setViewportSize({ width: 1520, height: 800 })
  await page.waitForFunction(
    (prevCols) => window.__shSpike.getTerminalSize().cols > prevCols,
    sizeBefore.cols,
    { timeout: 5_000 },
  )
  await new Promise((r) => setTimeout(r, 150))
  const sizeAfter = await page.evaluate(() => window.__shSpike.getTerminalSize())
  await page.evaluate(() => {
    window.__shSpike.clearPtyTranscript()
  })
  await page.click('#terminal')
  await page.keyboard.type('stty size', { delay: 15 })
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    ({ cols, rows }) => window.__shSpike.getPtyTranscript().includes(`${rows} ${cols}`),
    sizeAfter,
    { timeout: 10_000 },
  )
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.waitForFunction((prev) => window.__shSpike.getTerminalSize().cols === prev, sizeBefore.cols, {
    timeout: 5_000,
  })
  console.error('[spike] proof 2 passed:', JSON.stringify({ sizeBefore, sizeAfter }))

  // Proof 3: Bidirectional 9p filesystem + chmod 600 check
  await page.evaluate(async () => {
    await window.__shSpike.writeHostFile('/from-host.txt', 'hello-from-host')
    await window.__shSpike.writeHostFile('/test_ed25519', 'dummy-key-material\n')
  })

  const initialEntries = await page.evaluate(() => window.__shSpike.listFiles('/'))
  assert(
    initialEntries.some((e) => e.path === '/from-host.txt') &&
      initialEntries.some((e) => e.path === '/test_ed25519'),
    `Host->ListFiles check failed: ${JSON.stringify(initialEntries)}`,
  )

  const guestRead = await page.evaluate(async () => {
    return await window.__shSpike.exec('cat', ['/home/user/files/from-host.txt'])
  })
  assert(guestRead.exitCode === 0 && guestRead.stdout === 'hello-from-host', `Host->Guest read mismatch: ${JSON.stringify(guestRead)}`)

  const chmodRes = await page.evaluate(async () => {
    return await window.__shSpike.exec('sh', [
      '-c',
      'chmod 600 /home/user/files/test_ed25519 && stat -c %a /home/user/files/test_ed25519',
    ])
  })

  const guestWrite = await page.evaluate(async () => {
    return await window.__shSpike.exec('sh', [
      '-c',
      "printf 'hello-from-alpine' > /home/user/files/from-guest.txt",
    ])
  })
  assert(guestWrite.exitCode === 0, `Guest write failed: ${JSON.stringify(guestWrite)}`)

  const afterEntries = await page.evaluate(() => window.__shSpike.listFiles('/'))
  const edEntry = afterEntries.find((e) => e.path === '/test_ed25519')
  assert(
    afterEntries.some((e) => e.path === '/from-guest.txt') &&
      edEntry &&
      (edEntry.mode & 0o777) === 0o600,
    `Guest->Host listFiles check failed: ${JSON.stringify(afterEntries)}`,
  )
  const hostReadText = await page.evaluate(async () => {
    const bytes = await window.__shSpike.readHostFile('/from-guest.txt')
    return new TextDecoder().decode(new Uint8Array(bytes))
  })
  assert(hostReadText === 'hello-from-alpine', `Guest->Host read mismatch: ${JSON.stringify(hostReadText)}`)
  console.error('[spike] proof 3 passed:', JSON.stringify({ chmodRes }))

  // Proof 4: Real WebVPN egress + apk + ssh handshake
  console.error('[spike] running proof 4: wget http://example.com')
  const httpProbe = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sh', ['-c', 'wget -qO- http://example.com | head -n 5'])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(httpProbe.exitCode === 0 && httpProbe.stdout.includes('Example Domain'), `HTTP wget failed: ${JSON.stringify(httpProbe)}`)
  console.error('[spike] httpProbe:', JSON.stringify({ exitCode: httpProbe.exitCode, ms: httpProbe.ms }))

  console.error('[spike] running proof 4: sudo apk add --no-cache openssh-client')
  const apkInstall = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sudo', ['apk', 'add', '--no-cache', 'openssh-client'])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(apkInstall.exitCode === 0, `apk add openssh-client failed: ${JSON.stringify(apkInstall)}`)
  console.error('[spike] apkInstall:', JSON.stringify({ exitCode: apkInstall.exitCode, ms: apkInstall.ms }))

  console.error('[spike] running proof 4: wget https://example.com')
  const httpsProbe = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sh', ['-c', 'wget -qO- https://example.com | head -n 5'])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(httpsProbe.exitCode === 0 && httpsProbe.stdout.includes('Example Domain'), `HTTPS wget failed: ${JSON.stringify(httpsProbe)}`)
  console.error('[spike] httpsProbe:', JSON.stringify({ exitCode: httpsProbe.exitCode, ms: httpsProbe.ms }))

  console.error('[spike] running proof 4: ssh-keyscan github.com')
  const sshKeyscan = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('ssh-keyscan', ['-T', '10', 'github.com'])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(
    sshKeyscan.exitCode === 0 && (sshKeyscan.stdout.includes('ssh-ed25519') || sshKeyscan.stdout.includes('ecdsa-sha2') || sshKeyscan.stdout.includes('ssh-rsa')),
    `ssh-keyscan failed: ${JSON.stringify(sshKeyscan)}`,
  )
  console.error('[spike] sshKeyscan:', JSON.stringify({ exitCode: sshKeyscan.exitCode, ms: sshKeyscan.ms }))

  console.error('[spike] running proof 4: ssh -T git@github.com')
  const sshHandshake = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('ssh', [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-T',
      'git@github.com',
    ])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(
    sshHandshake.stderr.includes('Permission denied (publickey)') || sshHandshake.stdout.includes('Permission denied (publickey)'),
    `ssh handshake failed: ${JSON.stringify(sshHandshake)}`,
  )
  console.error('[spike] sshHandshake:', JSON.stringify({ exitCode: sshHandshake.exitCode, ms: sshHandshake.ms }))

  // Proof 5: Speed comparison vs docker-wasm (16 MiB dd + sha256sum)
  console.error('[spike] running proof 5: dd 16MiB + sha256sum')
  const ddBench = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sh', [
      '-c',
      'dd if=/dev/zero of=/tmp/x bs=1M count=16 2>&1 && sha256sum /tmp/x',
    ])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(
    ddBench.exitCode === 0 && ddBench.stdout.includes('080acf35a507ac9849cfcba47dc2ad83e01b75663a516279c8b9d243b719643e'),
    `dd/sha256sum failed: ${JSON.stringify(ddBench)}`,
  )

  const report = {
    mode: useXvfb ? 'xvfb' : 'headless',
    isolated,
    rangeCheck: { status: rangeRes.status, contentRange: rangeHeader, etag: etagHeader, coep: coepHeader },
    timings: { ...timings, promptSeenWallMs },
    initialPromptExcerpt: initialTranscript.slice(-200),
    resizeCheck: { before: sizeBefore, after: sizeAfter },
    chmod600Check: chmodRes,
    httpProbe: { exitCode: httpProbe.exitCode, ms: httpProbe.ms, ok: httpProbe.stdout.includes('Example Domain') },
    httpsProbe: { exitCode: httpsProbe.exitCode, ms: httpsProbe.ms, ok: httpsProbe.stdout.includes('Example Domain'), stderr: httpsProbe.stderr.slice(0, 200) },
    apkInstall: { exitCode: apkInstall.exitCode, ms: apkInstall.ms },
    sshKeyscan: { exitCode: sshKeyscan.exitCode, ms: sshKeyscan.ms, lines: sshKeyscan.stdout.trim().split('\n').length },
    sshHandshake: { exitCode: sshHandshake.exitCode, ms: sshHandshake.ms, stderr: sshHandshake.stderr.trim() },
    ddBench: {
      ms: ddBench.ms,
      mbPerSec: Number((16 / (ddBench.ms / 1000)).toFixed(2)),
      output: ddBench.stdout.trim(),
    },
    pageErrors,
    consoleErrors,
  }

  console.log(JSON.stringify(report, null, 2))
  assert(pageErrors.length === 0, `Uncaught pageerrors: ${JSON.stringify(pageErrors)}`)
  assert(consoleErrors.length === 0, `Console errors: ${JSON.stringify(consoleErrors)}`)
} finally {
  if (browser) {
    await browser.close().catch(() => {})
  }
  if (!preview.killed) {
    preview.kill('SIGTERM')
  }
  if (serverLogs && process.env.DEBUG_SERVER) {
    console.error(serverLogs)
  }
}
