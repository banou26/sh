import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Pinned here because the release's own distros.json cannot vouch for the image: its assets can be replaced.
const ALPINE = {
  unkernel: '0.3.0-261211-8c60aa6',
  size: 4_046_848,
  sha256: '562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc',
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(resolve(root, 'node_modules/unkernel/package.json'), 'utf8'))
const tag = `v${pkg.version}`
const releaseBase = `https://github.com/pithings/unkernel/releases/download/${tag}`
if (pkg.version !== ALPINE.unkernel) {
  throw new Error(
    `alpine.erofs is pinned for unkernel ${ALPINE.unkernel}, not ${pkg.version}: update ALPINE in scripts/fetch-distro.mjs from ${releaseBase}/distros.json`,
  )
}
const outDir = resolve(root, 'public/distros')
await mkdir(outDir, { recursive: true })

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

async function ensureVerifiedAsset({ url, fileName, expectedSha256, expectedSize, label, ghReleaseName }) {
  const destPath = resolve(outDir, fileName)
  if (existsSync(destPath)) {
    const existingHash = await sha256File(destPath)
    if (existingHash === expectedSha256) {
      console.log(`${fileName} already up to date (${existingHash})`)
      return
    }
  }

  console.log(`Downloading ${label}...`)
  const buf = await fetchUrlBuffer(url, ghReleaseName)

  const actualHash = createHash('sha256').update(buf).digest('hex')
  if (buf.length !== expectedSize || actualHash !== expectedSha256) {
    throw new Error(`${fileName} does not match its pin: got ${buf.length} bytes with sha256 ${actualHash}`)
  }
  const tmpPath = `${destPath}.tmp`
  await writeFile(tmpPath, buf)
  await rename(tmpPath, destPath)
  console.log(`Verified ${fileName} (${buf.length} bytes, sha256=${actualHash})`)
}

await ensureVerifiedAsset({
  url: `${releaseBase}/alpine.erofs`,
  fileName: 'alpine.erofs',
  expectedSha256: ALPINE.sha256,
  expectedSize: ALPINE.size,
  label: `alpine.erofs (${ALPINE.size} bytes) from ${tag}`,
  ghReleaseName: 'alpine.erofs',
})
