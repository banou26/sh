import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium, firefox, webkit } from 'playwright'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const useXvfb = process.argv.includes('--xvfb')
const skipSafari = process.argv.includes('--no-safari')
const urlArgIdx = process.argv.indexOf('--url')
const targetUrl = urlArgIdx !== -1 ? process.argv[urlArgIdx + 1] : null
const browsersArgIdx = process.argv.indexOf('--browsers')
const defaultBrowsers =
  process.platform === 'darwin'
    ? (skipSafari ? ['chromium', 'webkit'] : ['chromium', 'webkit', 'safari'])
    : ['chromium', 'firefox', 'webkit']
const selectedBrowsers = new Set(
  browsersArgIdx !== -1
    ? process.argv[browsersArgIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
    : defaultBrowsers,
)
const ENGINES = ['chromium', 'firefox', 'webkit', 'safari']
const unknownBrowsers = [...selectedBrowsers].filter((name) => !ENGINES.includes(name))
if (unknownBrowsers.length > 0) {
  throw new Error(`unknown --browsers ${unknownBrowsers.join(',')}: use ${ENGINES.join(',')}`)
}
const runSafari = process.platform === 'darwin' && selectedBrowsers.has('safari') && !skipSafari
if (!runSafari && !['chromium', 'firefox', 'webkit'].some((name) => selectedBrowsers.has(name))) {
  throw new Error('--browsers runs no engine here: safari needs macOS and no --no-safari')
}

const PORT = 4590
const BASE_URL = targetUrl ? targetUrl.replace(/\/+$/, '') : `http://127.0.0.1:${PORT}`
const MAX_PAGES_FILE_BYTES = 25 * 1024 * 1024

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

function checkBuildLimits(dir) {
  const stack = [dir]
  let maxFile = { path: '', size: 0 }
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        const size = statSync(full).size
        assert(size < MAX_PAGES_FILE_BYTES, `Build asset exceeds 25 MiB Pages limit: ${full} (${size} bytes)`)
        if (size > maxFile.size) maxFile = { path: full.slice(dir.length + 1), size }
      }
    }
  }
  assert(existsSync(join(dir, '_headers')), 'Missing build/_headers')
  return maxFile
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

async function verifyRangeHeaders(baseUrl) {
  const pageRes = await fetch(baseUrl)
  assert(pageRes.ok, `Expected 200 for ${baseUrl}, got ${pageRes.status}`)
  assert(pageRes.headers.get('cross-origin-opener-policy') === 'same-origin', 'Missing COOP same-origin on HTML')
  assert(pageRes.headers.get('cross-origin-embedder-policy') === 'require-corp', 'Missing COEP require-corp on HTML')
  assert(pageRes.headers.get('x-frame-options') === 'DENY', 'Missing X-Frame-Options: DENY on HTML')

  const rangeRes = await fetch(`${baseUrl}/distros/alpine.erofs`, {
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

  // Ensure conditional 304 revalidation preserves COOP/COEP headers (WebKit blocks workers on 304 without COEP).
  const htmlEtag = pageRes.headers.get('etag')
  if (htmlEtag) {
    const res304 = await fetch(baseUrl, { headers: { 'If-None-Match': htmlEtag } })
    if (res304.status === 304) {
      assert(
        res304.headers.get('cross-origin-embedder-policy') === 'require-corp',
        '304 response dropped Cross-Origin-Embedder-Policy',
      )
      assert(
        res304.headers.get('cross-origin-opener-policy') === 'same-origin',
        '304 response dropped Cross-Origin-Opener-Policy',
      )
    }
  }
  return { status: rangeRes.status, contentRange: rangeHeader, etag: etagHeader, coep: coepHeader }
}

async function waitForBootAndPrompt(page) {
  const navStart = Date.now()
  await page.waitForFunction(() => Boolean(window.__shSpike), null, { timeout: 20_000 })
  const timings = await page.evaluate(async () => await window.__shSpike.waitForReady())
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#terminal canvas')
    const transcript = window.__shSpike.getPtyTranscript()
    const clean = transcript
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .trimEnd()
    return canvas && canvas.width > 0 && canvas.height > 0 && /[⇒$#]$/.test(clean)
  }, null, { timeout: 25_000 })
  // Wait briefly for ash to finish consuming Ghostty's DSR reply.
  await new Promise((r) => setTimeout(r, 300))
  return { timings, promptSeenWallMs: Date.now() - navStart }
}

async function assertNormalLinuxAndWireNet(page, label, { includeTcpDns = true } = {}) {
  const sysctlCheck = await page.evaluate(async () => {
    return await window.__shSpike.exec('sh', [
      '-c',
      [
        'sysctl -n net.ipv4.ping_group_range',
        'sysctl -n fs.inotify.max_user_watches',
        'hostname -f',
        'ls -ld /bin/bbsuid /bin/su /usr/bin/passwd /usr/bin/traceroute',
      ].join(' && echo ---SEP--- && '),
    ])
  })
  const pingRangeLine = sysctlCheck.stdout.split('---SEP---')[0]?.replace(/\s+/g, ' ').trim()
  const watchesLine = sysctlCheck.stdout.split('---SEP---')[1]?.trim()
  assert(
    sysctlCheck.exitCode === 0 &&
      pingRangeLine === '0 2147483647' &&
      watchesLine === '524288' &&
      sysctlCheck.stdout.includes('/bin/bbsuid'),
    `${label} normal Linux defaults failed: ${JSON.stringify(sysctlCheck)}`,
  )

  const unprivIcmp = await page.evaluate(async () => {
    return await window.__shSpike.exec('sh', [
      '-c',
      [
        'id -u',
        'ping -c 1 -W 2 10.0.2.2',
        'ping -c 1 -s 2000 -W 2 10.0.2.2',
        'traceroute -n -m 2 -w 1 10.0.2.2',
        'traceroute -n -m 1 -w 1 8.8.8.8',
      ].join(' && echo ---SEP--- && '),
    ])
  })
  assert(
    unprivIcmp.exitCode === 0 &&
      unprivIcmp.stdout.startsWith('1000\n') &&
      unprivIcmp.stdout.includes('2008 bytes from 10.0.2.2') &&
      unprivIcmp.stdout.includes('1  10.0.2.2'),
    `${label} unprivileged ping/fragment/traceroute failed: ${JSON.stringify(unprivIcmp)}`,
  )

  await page.evaluate(async () => await window.__shSpike.waitForNetReady())

  const statusBefore = await page.evaluate(async () => await window.__shSpike.getNetStatus())
  assert(
    statusBefore.state === 'idle',
    `${label} expected initial IP tunnel status idle, got ${JSON.stringify(statusBefore)}`,
  )

  const offLinkPing = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sh', ['-c', 'ping -c 1 -W 2 8.8.8.8'])
    const deadline = Date.now() + 10_000
    let status = await window.__shSpike.getNetStatus()
    while (status.state === 'opening' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      status = await window.__shSpike.getNetStatus()
    }
    return { ...res, ms: Math.round(performance.now() - t0), status }
  })
  assert(
    (offLinkPing.status.state === 'blocked' &&
      offLinkPing.status.blockedReason === 'signed-out' &&
      offLinkPing.exitCode !== 0 &&
      offLinkPing.ms < 10_000) ||
      (offLinkPing.status.state === 'open' && offLinkPing.exitCode === 0),
    `${label} off-link IP tunnel ping check failed: ${JSON.stringify(offLinkPing)}`,
  )

  const wireDns = await page.evaluate(async () => {
    const t0 = performance.now()
    const res = await window.__shSpike.exec('sh', [
      '-c',
      'nslookup -type=TXT example.com && echo ---DIRECT-UDP--- && nslookup -type=AAAA example.com 8.8.8.8',
    ])
    return { ...res, ms: Math.round(performance.now() - t0) }
  })
  assert(
    wireDns.exitCode === 0 &&
      wireDns.stdout.includes('---DIRECT-UDP---') &&
      /Server:\s+8\.8\.8\.8/.test(wireDns.stdout) &&
      wireDns.stdout.includes('Address:'),
    `${label} wire UDP/DNS probe failed: ${JSON.stringify(wireDns)}`,
  )

  let tcpDnsMs = null
  if (includeTcpDns) {
    // 29-byte A query for example.com (TXID ab cd) prefixed with 2-byte TCP length (00 1d).
    const tcpDns = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sh', [
        '-c',
        "printf '\\x00\\x1d\\xab\\xcd\\x01\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x07example\\x03com\\x00\\x00\\x01\\x00\\x01' | nc -w 5 10.0.2.3 53 | dd bs=1 count=4 2>/dev/null | od -tx1 -An",
      ])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(
      tcpDns.exitCode === 0 && tcpDns.stdout.replace(/\s+/g, ' ').trim().endsWith('ab cd'),
      `${label} TCP DNS probe failed: ${JSON.stringify(tcpDns)}`,
    )
    tcpDnsMs = tcpDns.ms
  }

  return { udpDnsMs: wireDns.ms, tcpDnsMs }
}

async function testChromium(baseUrl) {
  const nixChrome = '/etc/profiles/per-user/banou/bin/google-chrome-stable'
  const executablePath = process.env.SH_CHROME || (existsSync(nixChrome) ? nixChrome : undefined)
  const chromeArgs = useXvfb
    ? ['--mute-audio', '--ozone-platform=x11']
    : ['--mute-audio', '--ozone-platform=headless', '--headless=new']

  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: !useXvfb,
    args: chromeArgs,
  })

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    const pageErrors = []
    const consoleErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    const isolated = await page.evaluate(() => window.crossOriginIsolated)
    assert(isolated === true, `Chromium crossOriginIsolated=${isolated}`)

    const boot = await waitForBootAndPrompt(page)
    const support = await page.evaluate(() => window.__shSpike.getSupport())
    assert(support?.ok === true, `Chromium support failed: ${JSON.stringify(support)}`)

    const startupTranscript = await page.evaluate(() => window.__shSpike.getPtyTranscript())
    assert(
      startupTranscript.includes('sh.fkn.app - in-browser Linux terminal') &&
        startupTranscript.includes('WebAssembly') &&
        startupTranscript.includes('download <path>') &&
        startupTranscript.includes('fsaa <path>') &&
        startupTranscript.includes('Drop files or folders'),
      `Chromium expected startup intro and help in console, got: ${JSON.stringify(startupTranscript)}`,
    )

    const layout = await page.evaluate(() => {
      const chrome = document.querySelector('header, aside, #sidebar, .topbar')
      const rect = document.getElementById('terminal-wrap')?.getBoundingClientRect()
      const hiddenAtRest = ['drop-overlay', 'action-prompt', 'toast'].every((id) => {
        const el = document.getElementById(id)
        return Boolean(el && el.hidden && getComputedStyle(el).display === 'none')
      })
      return {
        hasChrome: chrome !== null,
        hiddenAtRest,
        rect: rect ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height } : null,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      }
    })
    assert(
      !layout.hasChrome &&
        layout.hiddenAtRest &&
        layout.rect &&
        layout.rect.top === 0 &&
        layout.rect.left === 0 &&
        Math.abs(layout.rect.width - layout.innerWidth) <= 1 &&
        Math.abs(layout.rect.height - layout.innerHeight) <= 1,
      `Chromium expected fullscreen terminal without chrome, got ${JSON.stringify(layout)}`,
    )

    // Interactive PTY + resize via viewport change
    const sizeBefore = await page.evaluate(() => window.__shSpike.getTerminalSize())
    await page.click('#terminal')
    await page.evaluate(() => window.__shSpike.clearPtyTranscript())
    await page.keyboard.type('stty size', { delay: 15 })
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      ({ cols, rows }) => window.__shSpike.getPtyTranscript().includes(`${rows} ${cols}`),
      sizeBefore,
      { timeout: 10_000 },
    )
    await page.setViewportSize({ width: 1520, height: 800 })
    await page.waitForFunction((prev) => window.__shSpike.getTerminalSize().cols > prev, sizeBefore.cols, {
      timeout: 5_000,
    })
    const sizeAfter = await page.evaluate(() => window.__shSpike.getTerminalSize())
    await page.evaluate(() => window.__shSpike.clearPtyTranscript())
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

    // Bidirectional 9p + chmod 600 + dir + symlink + delete
    await page.evaluate(async () => {
      await window.__shSpike.writeHostFile('/from-host.txt', 'hello-from-host')
      await window.__shSpike.writeHostFile('/test_ed25519', 'dummy-key-material\n')
    })
    const initialEntries = await page.evaluate(() => window.__shSpike.listFiles('/'))
    assert(
      initialEntries.some((e) => e.path === '/from-host.txt') &&
        initialEntries.some((e) => e.path === '/test_ed25519'),
      `Chromium host listFiles check failed: ${JSON.stringify(initialEntries)}`,
    )

    const guestPrep = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        [
          'chmod 600 /home/user/files/test_ed25519',
          "printf 'hello-from-alpine' > /home/user/files/from-guest.txt",
          'mkdir -p /home/user/files/emptydir',
          'ln -sf from-guest.txt /home/user/files/link.txt',
          'rm -f /home/user/files/hello.txt',
          'stat -c %a /home/user/files/test_ed25519',
        ].join(' && '),
      ])
    })
    assert(guestPrep.exitCode === 0 && guestPrep.stdout.trim() === '600', `Chromium 9p prep failed: ${JSON.stringify(guestPrep)}`)

    const guestEntries = await page.evaluate(() => window.__shSpike.listFiles('/'))
    const edEntry = guestEntries.find((e) => e.path === '/test_ed25519')
    const dirEntry = guestEntries.find((e) => e.path === '/emptydir')
    const linkEntry = guestEntries.find((e) => e.path === '/link.txt')
    assert(
      guestEntries.some((e) => e.path === '/from-guest.txt') &&
        dirEntry?.type === 'dir' &&
        linkEntry?.type === 'symlink' &&
        linkEntry?.target === 'from-guest.txt' &&
        edEntry &&
        (edEntry.mode & 0o777) === 0o600 &&
        !guestEntries.some((e) => e.path === '/hello.txt'),
      `Chromium guest listFiles check failed: ${JSON.stringify(guestEntries)}`,
    )

    await page.evaluate(async () => await window.__shSpike.flushFs())

    // OPFS persistence across full page reload
    await page.reload({ waitUntil: 'domcontentloaded' })
    const reboot = await waitForBootAndPrompt(page)
    const afterReload = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        [
          'cat /home/user/files/from-host.txt',
          'cat /home/user/files/from-guest.txt',
          'stat -c %a /home/user/files/test_ed25519',
          'test -d /home/user/files/emptydir && echo DIR_OK',
          'readlink /home/user/files/link.txt',
          'test ! -e /home/user/files/hello.txt && echo DELETED_OK',
        ].join(' && printf "\\n" && '),
      ])
    })
    assert(
      afterReload.exitCode === 0 &&
        afterReload.stdout.includes('hello-from-host') &&
        afterReload.stdout.includes('hello-from-alpine') &&
        afterReload.stdout.includes('600') &&
        afterReload.stdout.includes('DIR_OK') &&
        afterReload.stdout.includes('from-guest.txt') &&
        afterReload.stdout.includes('DELETED_OK'),
      `Chromium reload persistence check failed: ${JSON.stringify(afterReload)}`,
    )

    // WebVPN egress + normal Linux user + UDP/TCP DNS + apk + ssh + 16 MiB dd
    const netChecks = await assertNormalLinuxAndWireNet(page, 'Chromium')

    const httpProbe = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sh', ['-c', 'out=$(wget -qO- http://example.com) && printf "%s\\n" "$out" | head -n 5'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(httpProbe.exitCode === 0 && httpProbe.stdout.includes('Example Domain'), `HTTP probe failed: ${JSON.stringify(httpProbe)}`)

    const httpsProbe = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sh', ['-c', 'out=$(wget -qO- https://example.com) && printf "%s\\n" "$out" | head -n 5'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(httpsProbe.exitCode === 0 && httpsProbe.stdout.includes('Example Domain'), `HTTPS probe failed: ${JSON.stringify(httpsProbe)}`)

    const apkInstall = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sudo', ['apk', 'add', '--no-cache', 'openssh-client'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(apkInstall.exitCode === 0, `apk add failed: ${JSON.stringify(apkInstall)}`)

    const sshKeyscan = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('ssh-keyscan', ['-T', '10', 'github.com'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(
      sshKeyscan.exitCode === 0 &&
        (sshKeyscan.stdout.includes('ssh-ed25519') || sshKeyscan.stdout.includes('ecdsa-sha2') || sshKeyscan.stdout.includes('ssh-rsa')),
      `ssh-keyscan failed: ${JSON.stringify(sshKeyscan)}`,
    )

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
      sshHandshake.stderr.includes('Permission denied (publickey)') ||
        sshHandshake.stdout.includes('Permission denied (publickey)'),
      `ssh handshake failed: ${JSON.stringify(sshHandshake)}`,
    )

    const ddBench = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sh', ['-c', 'dd if=/dev/zero of=/tmp/x bs=1M count=16 2>&1 && sha256sum /tmp/x'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(
      ddBench.exitCode === 0 && ddBench.stdout.includes('080acf35a507ac9849cfcba47dc2ad83e01b75663a516279c8b9d243b719643e'),
      `dd bench failed: ${JSON.stringify(ddBench)}`,
    )

    // CLI help override, drag-and-drop upload overlay, download CLI, and fsaa CLI
    const helpCheck = await page.evaluate(async () => {
      const mainHelp = await window.__shSpike.exec('sh', ['-lc', 'help'])
      const fsaaHelp = await window.__shSpike.exec('help', ['fsaa'])
      return { mainHelp, fsaaHelp }
    })
    assert(
      helpCheck.mainHelp.exitCode === 0 &&
        helpCheck.mainHelp.stdout.includes('download <path>') &&
        helpCheck.mainHelp.stdout.includes('fsaa <path>') &&
        helpCheck.fsaaHelp.exitCode === 0 &&
        helpCheck.fsaaHelp.stdout.includes('File System Access API'),
      `Chromium help check failed: ${JSON.stringify(helpCheck)}`,
    )

    await page.evaluate(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['hello from drop\n'], 'dropped.txt', { type: 'text/plain' }))
      window.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    const overlayVisible = await page.evaluate(() => {
      const el = document.getElementById('drop-overlay')
      return Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none')
    })
    assert(overlayVisible, 'Chromium drop-overlay did not appear on dragenter')

    await page.evaluate(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['hello from drop\n'], 'dropped.txt', { type: 'text/plain' }))
      window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await page.waitForFunction(
      () => {
        const overlay = document.getElementById('drop-overlay')
        const toast = document.getElementById('toast')
        return Boolean(
          overlay?.hidden &&
            toast &&
            !toast.hidden &&
            toast.textContent?.includes('Uploaded') &&
            toast.textContent?.includes('dropped.txt'),
        )
      },
      null,
      { timeout: 10_000 },
    )
    const droppedRead = await page.evaluate(async () => {
      return await window.__shSpike.exec('cat', ['/home/user/files/dropped.txt'])
    })
    assert(
      droppedRead.exitCode === 0 && droppedRead.stdout === 'hello from drop\n',
      `Chromium dropped file read failed: ${JSON.stringify(droppedRead)}`,
    )

    await page.evaluate(() => window.__shSpike.clearLastDownload())
    const dlFileRes = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        "printf 'dl-file-payload\\n' > /tmp/dl-test.txt && download /tmp/dl-test.txt",
      ])
    })
    const dlFile = await page.evaluate(() => {
      const d = window.__shSpike.getLastDownload()
      return d ? { filename: d.filename, size: d.size, text: new TextDecoder().decode(d.head) } : null
    })
    assert(
      dlFileRes.exitCode === 0 &&
        dlFile?.filename === 'dl-test.txt' &&
        dlFile?.text === 'dl-file-payload\n',
      `Chromium download file failed: res=${JSON.stringify(dlFileRes)} dl=${JSON.stringify(dlFile)}`,
    )

    await page.evaluate(() => window.__shSpike.clearLastDownload())
    const dlDirRes = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        "mkdir -p /tmp/dl-dir/sub && printf 'dir-item\\n' > /tmp/dl-dir/sub/note.txt && download /tmp/dl-dir",
      ])
    })
    const dlDir = await page.evaluate(() => {
      const d = window.__shSpike.getLastDownload()
      return d ? { filename: d.filename, mimeType: d.mimeType, size: d.size, head: Array.from(d.head.slice(0, 2)) } : null
    })
    assert(
      dlDirRes.exitCode === 0 &&
        dlDir?.filename === 'dl-dir.tar.gz' &&
        dlDir?.head[0] === 0x1f &&
        dlDir?.head[1] === 0x8b &&
        dlDir.size > 20,
      `Chromium download dir failed: res=${JSON.stringify(dlDirRes)} dl=${JSON.stringify(dlDir)}`,
    )

    const fsaaRes = await page.evaluate(async () => {
      const win = window
      const origPicker = win.showDirectoryPicker
      const makeDir = (name, seed) => {
        const children = new Map()
        const makeFile = (fname, text) => {
          let bytes = new TextEncoder().encode(text)
          let lm = Date.now()
          return {
            kind: 'file',
            name: fname,
            getFile: async () => new File([bytes.slice()], fname, { lastModified: lm }),
            createWritable: async () => {
              const chunks = []
              return {
                write: async (c) => chunks.push(typeof c === 'string' ? new TextEncoder().encode(c) : new Uint8Array(c)),
                close: async () => {
                  const total = chunks.reduce((s, c) => s + c.byteLength, 0)
                  const out = new Uint8Array(total)
                  let off = 0
                  for (const c of chunks) {
                    out.set(c, off)
                    off += c.byteLength
                  }
                  bytes = out
                  lm = Date.now()
                },
              }
            },
          }
        }
        for (const [k, v] of Object.entries(seed)) {
          children.set(k, makeFile(k, v))
        }
        return {
          kind: 'directory',
          name,
          children,
          getFileHandle: async (fname, opts) => {
            const cur = children.get(fname)
            if (cur) {
              if (cur.kind !== 'file') throw new DOMException('dir', 'TypeMismatchError')
              return cur
            }
            if (!opts?.create) throw new DOMException('missing', 'NotFoundError')
            const f = makeFile(fname, '')
            children.set(fname, f)
            return f
          },
          getDirectoryHandle: async (dname, opts) => {
            const cur = children.get(dname)
            if (cur) {
              if (cur.kind !== 'directory') throw new DOMException('file', 'TypeMismatchError')
              return cur
            }
            if (!opts?.create) throw new DOMException('missing', 'NotFoundError')
            const d = makeDir(dname, {})
            children.set(dname, d)
            return d
          },
          removeEntry: async (ename) => {
            if (!children.delete(ename)) throw new DOMException('missing', 'NotFoundError')
          },
          entries: async function* () {
            for (const pair of children.entries()) yield pair
          },
        }
      }

      const hostDir = makeDir('local-share', { 'hello-host.txt': 'from real host\n' })
      win.showDirectoryPicker = async () => hostDir
      try {
        const m = await win.__shSpike.exec('fsaa', ['/home/user/local'])
        const rw = await win.__shSpike.exec('sh', [
          '-c',
          'cat /home/user/local/hello-host.txt && printf "written by linux\\n" > /home/user/local/from-guest.txt',
        ])
        const hostWrote = await (await hostDir.children.get('from-guest.txt').getFile()).text()
        const st = await win.__shSpike.exec('fsaa', ['status'])
        const um = await win.__shSpike.exec('fsaa', ['unmount', '/home/user/local'])
        return { m, rw, hostWrote, st, um }
      } finally {
        win.showDirectoryPicker = origPicker
      }
    })
    assert(
      fsaaRes.m.exitCode === 0 &&
        fsaaRes.m.stdout.includes('mounted "local-share"') &&
        fsaaRes.rw.exitCode === 0 &&
        fsaaRes.rw.stdout === 'from real host\n' &&
        fsaaRes.hostWrote === 'written by linux\n' &&
        fsaaRes.st.stdout.includes('/home/user/local <-> local-share (rw)') &&
        fsaaRes.um.exitCode === 0,
      `Chromium fsaa direct check failed: ${JSON.stringify(fsaaRes)}`,
    )

    // Test SecurityError fallback prompt for fsaa
    await page.evaluate(() => {
      const win = window
      win.__origPickerForTest = win.showDirectoryPicker
      let calls = 0
      const makeDir = (name) => {
        const children = new Map()
        return {
          kind: 'directory',
          name,
          getFileHandle: async () => {
            throw new DOMException('missing', 'NotFoundError')
          },
          getDirectoryHandle: async () => {
            throw new DOMException('missing', 'NotFoundError')
          },
          removeEntry: async () => {
            throw new DOMException('missing', 'NotFoundError')
          },
          entries: async function* () {},
        }
      }
      win.showDirectoryPicker = async () => {
        calls++
        if (calls === 1) throw new DOMException('User activation required', 'SecurityError')
        return makeDir('prompted-share')
      }
      win.__pendingPromptFsaa = win.__shSpike.exec('fsaa', ['/home/user/prompted'])
    })
    await page.waitForSelector('#action-prompt:not([hidden])', { timeout: 5_000 })
    await page.click('#action-prompt-confirm')
    const promptedRes = await page.evaluate(async () => {
      const win = window
      try {
        const res = await win.__pendingPromptFsaa
        const um = await win.__shSpike.exec('fsaa', ['unmount', '/home/user/prompted'])
        return { res, um }
      } finally {
        win.showDirectoryPicker = win.__origPickerForTest
        delete win.__origPickerForTest
        delete win.__pendingPromptFsaa
      }
    })
    assert(
      promptedRes.res.exitCode === 0 &&
        promptedRes.res.stdout.includes('mounted "prompted-share"') &&
        promptedRes.um.exitCode === 0,
      `Chromium fsaa SecurityError prompt fallback failed: ${JSON.stringify(promptedRes)}`,
    )

    assert(pageErrors.length === 0, `Chromium pageerrors: ${JSON.stringify(pageErrors)}`)
    assert(consoleErrors.length === 0, `Chromium console.errors: ${JSON.stringify(consoleErrors)}`)

    return {
      ok: true,
      boot,
      reboot,
      resize: { sizeBefore, sizeAfter },
      ...netChecks,
      httpMs: httpProbe.ms,
      httpsMs: httpsProbe.ms,
      apkMs: apkInstall.ms,
      sshKeyscanMs: sshKeyscan.ms,
      sshHandshakeMs: sshHandshake.ms,
      ddMs: ddBench.ms,
      syncState: await page.evaluate(() => window.__shSpike.getSyncState()),
    }
  } finally {
    await browser.close().catch(() => {})
  }
}

async function testPlaywrightEngine(name, browserType, launchOpts, baseUrl) {
  console.error(`[verify] ${name}: launching persistent context`)
  const profileDir = mkdtempSync(join(tmpdir(), 'sh-pw-'))
  const context = await browserType.launchPersistentContext(profileDir, {
    ...launchOpts,
    viewport: { width: 1280, height: 800 },
  })
  try {
    const pageErrors = []
    const consoleErrors = []
    const watch = (p) => {
      p.on('pageerror', (e) => {
        pageErrors.push(e.message)
        console.error(`[${name} pageerror]`, e.message)
      })
      p.on('console', (m) => {
        if (m.type() === 'error') {
          consoleErrors.push(m.text())
          console.error(`[${name} console.error]`, m.text())
        }
      })
      return p
    }
    let page = watch(context.pages()[0] ?? (await context.newPage()))

    console.error(`[verify] ${name}: goto`)
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    const isolated = await page.evaluate(() => window.crossOriginIsolated)
    assert(isolated === true, `${name} crossOriginIsolated=${isolated}`)

    console.error(`[verify] ${name}: waiting for boot & prompt`)
    await page.waitForFunction(() => Boolean(window.__shSpike), null, { timeout: 20_000 })
    const boot = await waitForBootAndPrompt(page)
    const support = await page.evaluate(() => window.__shSpike.getSupport())
    assert(support?.ok === true, `${name} support failed: ${JSON.stringify(support)}`)

    console.error(`[verify] ${name}: writing persist file + chmod 600`)
    const prep = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        "printf 'persist-ok' > /home/user/files/cross.txt && chmod 600 /home/user/files/cross.txt && stat -c %a /home/user/files/cross.txt",
      ])
    })
    assert(prep.exitCode === 0 && prep.stdout.trim() === '600', `${name} file prep failed: ${JSON.stringify(prep)}`)
    console.error(`[verify] ${name}: flushing OPFS`)
    await page.evaluate(async () => await window.__shSpike.flushFs())

    // A fresh tab in the same profile, not page.reload(): Playwright's Firefox (1.64.1 with Firefox 157) never sees the
    // reload of a cross-origin-isolated page on 127.0.0.1 commit, although Firefox reloads it.
    console.error(`[verify] ${name}: reopening the page in a new tab`)
    const next = watch(await context.newPage())
    await page.close()
    page = next
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    const reboot = await waitForBootAndPrompt(page)
    console.error(`[verify] ${name}: checking persisted file after reload`)
    const afterReload = await page.evaluate(async () => {
      return await window.__shSpike.exec('sh', [
        '-c',
        'cat /home/user/files/cross.txt && printf ":" && stat -c %a /home/user/files/cross.txt',
      ])
    })
    assert(afterReload.exitCode === 0 && afterReload.stdout.trim() === 'persist-ok:600', `${name} reload persistence failed: ${JSON.stringify(afterReload)}`)

    console.error(`[verify] ${name}: waiting for FKN data plane, Linux checks & http probe`)
    const netChecks = await assertNormalLinuxAndWireNet(page, name)

    const httpProbe = await page.evaluate(async () => {
      const t0 = performance.now()
      const res = await window.__shSpike.exec('sh', ['-c', 'out=$(wget -qO- http://example.com) && printf "%s\\n" "$out" | head -n 5'])
      return { ...res, ms: Math.round(performance.now() - t0) }
    })
    assert(httpProbe.exitCode === 0 && httpProbe.stdout.includes('Example Domain'), `${name} HTTP probe failed: ${JSON.stringify(httpProbe)}`)

    assert(pageErrors.length === 0, `${name} pageerrors: ${JSON.stringify(pageErrors)}`)
    assert(consoleErrors.length === 0, `${name} console.errors: ${JSON.stringify(consoleErrors)}`)

    console.error(`[verify] ${name}: passed`)
    return { ok: true, boot, reboot, ...netChecks, httpMs: httpProbe.ms, support }
  } finally {
    await context.close().catch(() => {})
    rmSync(profileDir, { recursive: true, force: true })
  }
}

async function wdRequest(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json()
  if (!res.ok || data.value?.error) {
    throw new Error(`WebDriver ${method} ${path} failed (${res.status}): ${JSON.stringify(data)}`)
  }
  return data.value
}

async function waitForDriver(base, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/status`)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('safaridriver did not become ready')
}

async function runRealSafari(baseUrl) {
  try {
    execFileSync('osascript', ['-e', 'set volume with output muted'])
  } catch {}
  try {
    execFileSync('pkill', ['-TERM', '-x', 'Safari'])
  } catch {}
  await new Promise((r) => setTimeout(r, 2000))

  const wdPort = 4455
  const wdBase = `http://127.0.0.1:${wdPort}`
  const driver = spawn('safaridriver', ['-p', String(wdPort)], { stdio: ['ignore', 'pipe', 'pipe'] })
  let sessionId = null

  try {
    await waitForDriver(wdBase)
    const created = await wdRequest(wdBase, 'POST', '/session', {
      capabilities: { alwaysMatch: { browserName: 'safari' } },
    })
    sessionId = created.sessionId
    await wdRequest(wdBase, 'POST', `/session/${sessionId}/timeouts`, { script: 60_000, pageLoad: 30_000 })
    await wdRequest(wdBase, 'POST', `/session/${sessionId}/url`, { url: baseUrl })

    const execSync = (script, args = []) =>
      wdRequest(wdBase, 'POST', `/session/${sessionId}/execute/sync`, { script, args })
    const execAsync = (script, args = []) =>
      wdRequest(wdBase, 'POST', `/session/${sessionId}/execute/async`, { script, args })

    const envInfo = await execSync(
      'return { ua: navigator.userAgent, isolated: window.crossOriginIsolated, jspi: typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function" }',
    )
    assert(envInfo.isolated === true, `Safari crossOriginIsolated=${envInfo.isolated}`)
    assert(envInfo.jspi === true, `Safari JSPI unavailable: ${JSON.stringify(envInfo)}`)

    const boot = await execAsync(
      `const done = arguments[0];
      const deadline = Date.now() + 30000;
      const poll = () => {
        if (window.__shSpike) {
          window.__shSpike.waitForReady().then(
            (timings) => {
              const waitPrompt = () => {
                const canvas = document.querySelector('#terminal canvas');
                const clean = window.__shSpike.getPtyTranscript()
                  .replace(/\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)/g, '')
                  .replace(/\\x1b\\[[0-9;?]*[A-Za-z]/g, '')
                  .trimEnd();
                if (canvas && canvas.width > 0 && canvas.height > 0 && /[⇒$#]$/.test(clean)) {
                  setTimeout(() => done({ ok: true, timings, support: window.__shSpike.getSupport() }), 300);
                  return;
                }
                if (Date.now() > deadline) { done({ ok: false, error: 'prompt timeout', clean, timings }); return; }
                setTimeout(waitPrompt, 100);
              };
              waitPrompt();
            },
            (err) => done({ ok: false, error: String(err), support: window.__shSpike.getSupport() })
          );
          return;
        }
        if (Date.now() > deadline) { done({ ok: false, error: 'timeout waiting for __shSpike' }); return; }
        setTimeout(poll, 100);
      };
      poll();`,
    )
    assert(boot.ok, `Safari boot failed: ${JSON.stringify(boot)}`)

    const persistRes = await execAsync(
      `const done = arguments[0];
      (async () => {
        try {
          const prep = await window.__shSpike.exec('sh', ['-c', "printf 'safari-ok' > /home/user/files/safari.txt && chmod 600 /home/user/files/safari.txt && stat -c %a /home/user/files/safari.txt"]);
          await window.__shSpike.flushFs();
          done({ ok: prep.exitCode === 0 && prep.stdout.trim() === '600', prep });
        } catch (err) {
          done({ ok: false, error: String(err) });
        }
      })();`,
    )
    assert(persistRes.ok, `Safari file write failed: ${JSON.stringify(persistRes)}`)

    // Full reload inside Safari to verify OPFS persistence
    await wdRequest(wdBase, 'POST', `/session/${sessionId}/refresh`, {})
    const afterReload = await execAsync(
      `const done = arguments[0];
      const deadline = Date.now() + 45000;
      const run = async () => {
        try {
          await window.__shSpike.waitForReady();
          const check = await window.__shSpike.exec('sh', ['-c', 'cat /home/user/files/safari.txt && printf ":" && stat -c %a /home/user/files/safari.txt']);
          const linuxCheck = await window.__shSpike.exec('sh', ['-c', 'sysctl -n net.ipv4.ping_group_range && ping -c 1 -s 2000 -W 2 10.0.2.2 && traceroute -n -m 1 -w 1 8.8.8.8']);
          await window.__shSpike.waitForNetReady();
          const offLinkPing = await window.__shSpike.exec('sh', ['-c', 'ping -c 1 -W 2 8.8.8.8']);
          const statusDeadline = Date.now() + 10000;
          let netStatus = await window.__shSpike.getNetStatus();
          while (netStatus.state === 'opening' && Date.now() < statusDeadline) {
            await new Promise((r) => setTimeout(r, 100));
            netStatus = await window.__shSpike.getNetStatus();
          }
          const wireDns = await window.__shSpike.exec('sh', ['-c', 'nslookup -type=TXT example.com && nslookup -type=AAAA example.com 8.8.8.8']);
          const http = await window.__shSpike.exec('sh', ['-c', 'out=$(wget -qO- http://example.com) && printf "%s\\n" "$out" | head -n 5']);
          done({ ok: true, check, linuxCheck, offLinkPing, netStatus, wireDns, http });
        } catch (err) {
          done({ ok: false, error: String(err) });
        }
      };
      const poll = () => {
        if (window.__shSpike) { void run(); return; }
        if (Date.now() > deadline) { done({ ok: false, error: 'timeout waiting after reload' }); return; }
        setTimeout(poll, 100);
      };
      poll();`,
    )
    assert(
      afterReload.ok &&
        afterReload.check.exitCode === 0 &&
        afterReload.check.stdout.trim() === 'safari-ok:600' &&
        afterReload.linuxCheck.exitCode === 0 &&
        afterReload.linuxCheck.stdout.includes('2008 bytes from 10.0.2.2') &&
        afterReload.linuxCheck.stdout.includes('1  10.0.2.2') &&
        ((afterReload.netStatus.state === 'blocked' &&
          afterReload.netStatus.blockedReason === 'signed-out' &&
          afterReload.offLinkPing.exitCode !== 0) ||
          (afterReload.netStatus.state === 'open' && afterReload.offLinkPing.exitCode === 0)) &&
        afterReload.wireDns.exitCode === 0 &&
        afterReload.wireDns.stdout.includes('8.8.8.8') &&
        afterReload.http.exitCode === 0 &&
        afterReload.http.stdout.includes('Example Domain'),
      `Safari reload/Linux/UDP/HTTP failed: ${JSON.stringify(afterReload)}`,
    )

    return { ok: true, envInfo, boot }
  } finally {
    if (sessionId) {
      await fetch(`${wdBase}/session/${sessionId}`, { method: 'DELETE' }).catch(() => {})
    }
    if (!driver.killed) {
      driver.kill('SIGTERM')
    }
    try {
      execFileSync('pkill', ['-TERM', '-x', 'Safari'])
    } catch {}
  }
}

let preview = null
try {
  let maxAsset = null
  if (!targetUrl) {
    // --strictPort only makes preview exit on a taken port, and waitForServer would then pass against whatever holds it.
    await new Promise((done, fail) => {
      const probe = createServer().once('error', fail).listen(PORT, '127.0.0.1', () => probe.close(done))
    })
    maxAsset = checkBuildLimits(resolve(root, 'build'))
    preview = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await waitForServer(BASE_URL)
    const served = await (await fetch(BASE_URL)).text()
    assert(served === readFileSync(resolve(root, 'build/index.html'), 'utf8'), `port ${PORT} is not serving this build`)
  }

  const rangeCheck = await verifyRangeHeaders(BASE_URL)
  if (selectedBrowsers.has('chromium')) console.error('[verify] Chromium: starting')
  const chromiumReport = selectedBrowsers.has('chromium') ? await testChromium(BASE_URL) : { skipped: true }
  if (selectedBrowsers.has('chromium')) console.error('[verify] Chromium: passed')
  const firefoxReport = selectedBrowsers.has('firefox')
    ? await testPlaywrightEngine(
        'Firefox',
        firefox,
        { headless: true, firefoxUserPrefs: { 'media.volume_scale': '0.0' } },
        BASE_URL,
      )
    : { skipped: true }
  const webkitReport = selectedBrowsers.has('webkit')
    ? await testPlaywrightEngine('Playwright WebKit', webkit, { headless: true }, BASE_URL)
    : { skipped: true }
  if (runSafari) console.error('[verify] Safari 27.2: starting')
  const safariReport = runSafari ? await runRealSafari(BASE_URL) : { skipped: true }

  console.log(
    JSON.stringify(
      {
        baseUrl: BASE_URL,
        maxAsset,
        rangeCheck,
        chromium: chromiumReport,
        firefox: firefoxReport,
        webkit: webkitReport,
        safari: safariReport,
      },
      null,
      2,
    ),
  )
} finally {
  if (preview && !preview.killed) {
    preview.kill('SIGTERM')
  }
}
