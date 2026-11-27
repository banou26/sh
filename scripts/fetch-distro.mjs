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

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function fetchBuffer(name) {
  const url = `${releaseBase}/${name}`
  try {
    const res = await fetch(url, { redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
    return Buffer.from(await res.arrayBuffer())
  } catch (err) {
    const tmpFile = resolve(outDir, `${name}.gh-tmp`)
    try {
      execFileSync('gh', ['release', 'download', tag, '--repo', 'pithings/unkernel', '--pattern', name, '--output', tmpFile, '--clobber'], {
        stdio: 'inherit',
      })
    } catch {
      throw err
    }
    const buf = await readFile(tmpFile)
    await rename(tmpFile, resolve(outDir, name))
    return buf
  }
}

const distrosPath = resolve(outDir, 'distros.json')
const distrosBuf = await fetchBuffer('distros.json')
await writeFile(distrosPath, distrosBuf)
const distrosManifest = JSON.parse(distrosBuf.toString('utf8'))
const alpine = distrosManifest.distros?.find((d) => d.name === 'alpine')
if (!alpine) {
  throw new Error(`alpine entry not found in distros.json for ${tag}`)
}

const erofsPath = resolve(outDir, alpine.file)
if (existsSync(erofsPath)) {
  const existingHash = await sha256File(erofsPath)
  if (existingHash === alpine.sha256) {
    console.log(`${alpine.file} already up to date (${existingHash})`)
    process.exit(0)
  }
}

console.log(`Downloading ${alpine.file} (${alpine.size} bytes) from ${tag}...`)
const erofsBuf = await fetchBuffer(alpine.file)
const actualHash = createHash('sha256').update(erofsBuf).digest('hex')
if (actualHash !== alpine.sha256) {
  throw new Error(`SHA-256 mismatch for ${alpine.file}: expected ${alpine.sha256}, got ${actualHash}`)
}
const tmpErofs = `${erofsPath}.tmp`
await writeFile(tmpErofs, erofsBuf)
await rename(tmpErofs, erofsPath)
console.log(`Verified ${alpine.file} (${erofsBuf.length} bytes, sha256=${actualHash})`)
