import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(resolve(root, 'node_modules/unkernel/package.json'), 'utf8'))
const tag = `v${pkg.version}`
const releaseBase = `https://github.com/pithings/unkernel/releases/download/${tag}`
const outDir = resolve(root, 'public/distros')
await mkdir(outDir, { recursive: true })

const BUSYBOX_SUID_APK_URL =
  process.env.SH_BUSYBOX_SUID_URL ||
  'https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/busybox-suid-1.37.0-r31.apk'
const BUSYBOX_SUID_APK_FILE = 'busybox-suid.apk'
const BUSYBOX_SUID_APK_SHA256 = '33b17093e4a43cb2d654462a5062cd6706472cf0d1fe534b01e083c18fd009ae'

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function fetchUrlBuffer(url, ghReleaseName) {
  try {
    const res = await fetch(url, { redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
    return Buffer.from(await res.arrayBuffer())
  } catch (err) {
    if (!ghReleaseName) throw err
    const tmpFile = resolve(outDir, `${ghReleaseName}.gh-tmp`)
    try {
      execFileSync(
        'gh',
        ['release', 'download', tag, '--repo', 'pithings/unkernel', '--pattern', ghReleaseName, '--output', tmpFile, '--clobber'],
        { stdio: 'inherit' },
      )
    } catch {
      throw err
    }
    const buf = await readFile(tmpFile)
    await rename(tmpFile, resolve(outDir, ghReleaseName))
    return buf
  }
}

async function ensureVerifiedAsset({ url, fileName, expectedSha256, label, ghReleaseName, optional = false }) {
  const destPath = resolve(outDir, fileName)
  if (existsSync(destPath)) {
    const existingHash = await sha256File(destPath)
    if (existingHash === expectedSha256) {
      console.log(`${fileName} already up to date (${existingHash})`)
      return
    }
  }

  console.log(`Downloading ${label}...`)
  let buf
  try {
    buf = await fetchUrlBuffer(url, ghReleaseName)
  } catch (err) {
    if (!optional) throw err
    console.warn(`Warning: optional asset ${fileName} download failed (${err instanceof Error ? err.message : String(err)}); continuing without it`)
    return
  }

  const actualHash = createHash('sha256').update(buf).digest('hex')
  if (actualHash !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${fileName}: expected ${expectedSha256}, got ${actualHash}`)
  }
  const tmpPath = `${destPath}.tmp`
  await writeFile(tmpPath, buf)
  await rename(tmpPath, destPath)
  console.log(`Verified ${fileName} (${buf.length} bytes, sha256=${actualHash})`)
}

const distrosPath = resolve(outDir, 'distros.json')
const distrosBuf = await fetchUrlBuffer(`${releaseBase}/distros.json`, 'distros.json')
await writeFile(distrosPath, distrosBuf)
const distrosManifest = JSON.parse(distrosBuf.toString('utf8'))
const alpine = distrosManifest.distros?.find((d) => d.name === 'alpine')
if (!alpine) {
  throw new Error(`alpine entry not found in distros.json for ${tag}`)
}

await ensureVerifiedAsset({
  url: `${releaseBase}/${alpine.file}`,
  fileName: alpine.file,
  expectedSha256: alpine.sha256,
  label: `${alpine.file} (${alpine.size} bytes) from ${tag}`,
  ghReleaseName: alpine.file,
})

await ensureVerifiedAsset({
  url: BUSYBOX_SUID_APK_URL,
  fileName: BUSYBOX_SUID_APK_FILE,
  expectedSha256: BUSYBOX_SUID_APK_SHA256,
  label: `${BUSYBOX_SUID_APK_FILE} (busybox=1.37.0-r31)`,
  optional: true,
})
