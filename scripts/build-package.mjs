import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { build } from 'vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

import { patchUnkernel, UNKERNEL_PIN } from './unkernel-patch.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DIST_DIR = join(ROOT, 'dist')
const ASSETS_DIR = join(DIST_DIR, 'assets')
const CHUNK_BYTES = 1024 * 1024
const ALPINE_SRC = join(ROOT, 'public/distros/alpine.erofs')
const BUSYBOX_SUID_SRC = join(ROOT, 'public/distros/busybox-suid.apk')

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')

function splitIntoChunks(bytes, prefix, outDir) {
  const names = []
  let part = 0
  for (let off = 0; off < bytes.byteLength; off += CHUNK_BYTES) {
    const end = Math.min(off + CHUNK_BYTES, bytes.byteLength)
    const name = `${prefix}-${String(part).padStart(2, '0')}.bin`
    writeFileSync(join(outDir, name), bytes.subarray(off, end))
    names.push(`./assets/${name}`)
    part++
  }
  return names
}

function stripUnusedUnkernelBundledAssets() {
  const targets = [
    'new URL("./unkernel.wasm", import.meta.url)',
    'new URL("./virgl.mjs", import.meta.url)',
    'new URL("./virgl.wasm", import.meta.url)',
    'new URL("./kwvk-naga.wasm", import.meta.url)',
  ]
  return {
    name: 'sh-strip-unkernel-bundled-assets',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/node_modules/unkernel/dist/web.mjs')) {
        return null
      }
      let next = code
      for (const expr of targets) {
        next = next.replaceAll(expr, 'undefined')
      }
      return next === code ? null : { code: next, map: null }
    },
  }
}

const workerPolyfills = () =>
  nodePolyfills({
    include: ['buffer', 'events', 'process', 'stream'],
    globals: { Buffer: true, global: true, process: true },
    protocolImports: false,
  })

function buildLicensesText(kernelSha256, alpineSha256, hasBusyboxApk) {
  return [
    '@banou/sh package third-party and copyleft notices',
    '',
    '1. @banou/sh, ghostty-web, and unkernel SDK',
    '   License: MIT',
    '   Source: https://github.com/banou26/sh',
    '',
    `2. Linux kernel (unkernel ${UNKERNEL_PIN}, assets/kernel-*.bin)`,
    '   License: GPL-2.0',
    `   SHA-256 (reassembled): ${kernelSha256}`,
    '   Modifications applied by sh (APP-2265, APP-2266, APP-2330):',
    '   See scripts/unkernel-linux.patch and scripts/unkernel-patch.mjs in',
    '   https://github.com/banou26/sh',
    '   Upstream kernel source and unkernel patches:',
    '   https://github.com/pithings/unkernel',
    '',
    '3. Alpine Linux root filesystem (assets/alpine-*.bin)',
    '   License: Alpine Linux package licenses (including BusyBox GPL-2.0)',
    `   SHA-256 (reassembled): ${alpineSha256}`,
    '   Upstream image release:',
    `   https://github.com/pithings/unkernel/releases/tag/v${UNKERNEL_PIN}`,
    ...(hasBusyboxApk
      ? [
          '',
          '4. busybox-suid package (assets/busybox-suid.apk)',
          '   License: GPL-2.0',
        ]
      : []),
    '',
  ].join('\n')
}

async function main() {
  if (!existsSync(ALPINE_SRC)) {
    throw new Error('Missing public/distros/alpine.erofs: run "npm run fetch-distro" first')
  }

  const patchResult = patchUnkernel(ROOT)
  console.log(`unkernel ${UNKERNEL_PIN}: ${patchResult.patched ? 'patched' : 'already patched'}`)

  rmSync(DIST_DIR, { recursive: true, force: true })
  mkdirSync(ASSETS_DIR, { recursive: true })

  const kernelBytes = readFileSync(patchResult.path)
  if (!WebAssembly.validate(kernelBytes)) {
    throw new Error('Patched unkernel.wasm failed WebAssembly.validate()')
  }
  const alpineBytes = readFileSync(ALPINE_SRC)

  const kernelChunks = splitIntoChunks(kernelBytes, 'kernel', ASSETS_DIR)
  const distroChunks = splitIntoChunks(alpineBytes, 'alpine', ASSETS_DIR)

  // Verify reassembled kernel matches byte-for-byte.
  const reassembledKernel = Buffer.concat(
    kernelChunks.map((rel) => readFileSync(join(DIST_DIR, rel.slice(2)))),
  )
  if (Buffer.compare(reassembledKernel, kernelBytes) !== 0) {
    throw new Error('Reassembled kernel chunks do not match source unkernel.wasm')
  }

  let busyboxSuidApk = null
  if (existsSync(BUSYBOX_SUID_SRC) && statSync(BUSYBOX_SUID_SRC).size > 0) {
    copyFileSync(BUSYBOX_SUID_SRC, join(ASSETS_DIR, 'busybox-suid.apk'))
    busyboxSuidApk = './assets/busybox-suid.apk'
  }

  writeFileSync(
    join(DIST_DIR, 'LICENSES.txt'),
    buildLicensesText(sha256Hex(kernelBytes), sha256Hex(alpineBytes), busyboxSuidApk !== null),
  )

  const manifest = {
    workerUrl: './vm.worker.js',
    kernelChunks,
    kernelSize: kernelBytes.byteLength,
    distroChunks,
    distroSize: alpineBytes.byteLength,
    busyboxSuidApk,
  }

  const assertSelfContained = (result, label) => {
    const out = Array.isArray(result) ? result[0].output : result.output
    const chunks = out.filter((item) => item.type === 'chunk')
    if (chunks.length !== 1) {
      throw new Error(`${label} emitted ${chunks.length} chunks, expected 1`)
    }
    const c = chunks[0]
    if (c.imports.length > 0 || c.dynamicImports.length > 0 || c.exports.length > 0) {
      throw new Error(
        `${label} is not self-contained (imports=${JSON.stringify(c.imports)}, dynamicImports=${JSON.stringify(c.dynamicImports)}, exports=${JSON.stringify(c.exports)})`,
      )
    }
  }

  const workerBuild = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    resolve: {
      dedupe: ['@fkn/lib', 'osra'],
    },
    plugins: [stripUnusedUnkernelBundledAssets(), workerPolyfills()],
    build: {
      target: 'esnext',
      outDir: DIST_DIR,
      emptyOutDir: false,
      minify: true,
      assetsInlineLimit: 1024 * 1024,
      lib: {
        entry: join(ROOT, 'src/package/vm.worker.ts'),
        formats: ['es'],
        fileName: () => 'vm.worker.js',
      },
      rollupOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  })
  assertSelfContained(workerBuild, 'dist/vm.worker.js')

  const indexBuild = await build({
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    define: {
      __SH_PACKAGE_ASSETS__: JSON.stringify(manifest),
    },
    resolve: {
      dedupe: ['@fkn/lib', 'osra'],
    },
    plugins: [workerPolyfills()],
    build: {
      target: 'esnext',
      outDir: DIST_DIR,
      emptyOutDir: false,
      minify: true,
      assetsInlineLimit: 1024 * 1024,
      lib: {
        entry: join(ROOT, 'src/package/index.ts'),
        formats: ['es'],
        fileName: () => 'index.js',
      },
      rollupOptions: {
        output: {
          codeSplitting: false,
        },
      },
    },
  })
  assertSelfContained(indexBuild, 'dist/index.js')

  const indexBytes = statSync(join(DIST_DIR, 'index.js')).size
  const workerBytes = statSync(join(DIST_DIR, 'vm.worker.js')).size
  console.log(
    `built dist/: index.js=${indexBytes}B vm.worker.js=${workerBytes}B kernelChunks=${kernelChunks.length} distroChunks=${distroChunks.length} busyboxApk=${busyboxSuidApk ? 'yes' : 'no'}`,
  )
}

await main()
