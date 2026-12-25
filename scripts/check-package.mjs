#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const signed = process.argv.includes('--signed')
const failures = []
const check = (ok, line) => {
  if (!ok) failures.push(line)
}
const read = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '')
const size = (path) => (existsSync(join(root, path)) ? statSync(join(root, path)).size : 0)

const pkg = JSON.parse(read('package.json') || '{}')
check(!('private' in pkg), 'package.json is private')
check(pkg.name === '@banou/sh', `package.json name is ${pkg.name}`)
check(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\w.-]+)?$/.test(pkg.version ?? ''), `package.json version ${pkg.version} is not an exact semver`)
check(pkg.main === 'dist/index.js', `package.json main is ${pkg.main}`)
check(pkg.license === 'MIT', `package.json license is ${pkg.license}`)
check(pkg.homepage === 'https://sh.fkn.app', `package.json homepage is ${pkg.homepage}`)
check(pkg.publishConfig?.access === 'public', 'package.json publishConfig.access is not public')
check(!('dependencies' in pkg), 'package.json must not declare runtime dependencies')
check(
  Array.isArray(pkg.keywords) &&
    pkg.keywords.includes('fkn') &&
    pkg.keywords.includes('fkn-type:app') &&
    pkg.keywords.includes('fkn-extra:page-view@1'),
  'package.json keywords must include fkn, fkn-type:app, and fkn-extra:page-view@1',
)

check(
  pkg.fkn?.app === 'fkn:app:1ch3kkqo3mzjevkmrmvszflllyhmvgupsaezpyafnosvn5meprgba',
  `package.json fkn.app is ${pkg.fkn?.app}`,
)
check(pkg.fkn?.signed === true, 'package.json fkn.signed must be true')
check(pkg.fkn?.url === 'https://sh.fkn.app/', `package.json fkn.url is ${pkg.fkn?.url}`)
check(
  Array.isArray(pkg.fkn?.embed) && pkg.fkn.embed.includes('*'),
  'package.json fkn.embed must include "*"',
)
check(
  Array.isArray(pkg.fkn?.protocols) && pkg.fkn.protocols.includes('page-view@1'),
  'package.json fkn.protocols must include "page-view@1"',
)
check(
  Array.isArray(pkg.fkn?.network) && pkg.fkn.network.includes('<all_urls>'),
  'package.json fkn.network must include "<all_urls>"',
)
check(typeof pkg.fkn?.background === 'string' && typeof pkg.fkn?.cover === 'string', 'package.json fkn has no background or cover')
const screenshots = Array.isArray(pkg.fkn?.screenshots) ? pkg.fkn.screenshots : []
check(
  screenshots.length >= 1 && screenshots.length <= 6 && screenshots.every((item) => typeof item === 'string'),
  'package.json fkn.screenshots must list 1 to 6 string paths',
)
const art = [pkg.fkn?.background, pkg.fkn?.cover, ...screenshots].filter((path) => typeof path === 'string')

const assetsDir = join(root, 'dist/assets')
const assetFiles = existsSync(assetsDir) ? readdirSync(assetsDir).sort() : []
const kernelChunks = assetFiles.filter((name) => /^kernel-\d+\.bin$/.test(name))
const alpineChunks = assetFiles.filter((name) => /^alpine-\d+\.bin$/.test(name))
const hasBusyboxApk = assetFiles.includes('busybox-suid.apk')

check(kernelChunks.length > 0, 'dist/assets/kernel-*.bin chunks are missing')
check(alpineChunks.length > 0, 'dist/assets/alpine-*.bin chunks are missing')

for (const name of [...kernelChunks, ...alpineChunks]) {
  const bytes = size(`dist/assets/${name}`)
  check(bytes > 0 && bytes <= 1024 * 1024, `dist/assets/${name} is ${bytes} bytes, expected 1..1048576`)
}

if (kernelChunks.length > 0) {
  const kernelBuf = Buffer.concat(kernelChunks.map((name) => readFileSync(join(assetsDir, name))))
  check(WebAssembly.validate(kernelBuf), 'reassembled dist/assets/kernel-*.bin failed WebAssembly.validate()')
  check(kernelBuf.includes('metatimeout=0x0a'), 'reassembled kernel is missing metatimeout=0x0a patch')
  check(!kernelBuf.includes('metatimeout=1000'), 'reassembled kernel still contains unpatched metatimeout=1000')
}

const EXPECTED = [
  'LICENSE',
  'README.md',
  'dist/LICENSES.txt',
  'dist/index.js',
  'dist/vm.worker.js',
  ...kernelChunks.map((name) => `dist/assets/${name}`),
  ...alpineChunks.map((name) => `dist/assets/${name}`),
  ...(hasBusyboxApk ? ['dist/assets/busybox-suid.apk'] : []),
  ...(signed ? ['fkn.json'] : []),
  'package.json',
  'public/icons/sh-192.png',
  'public/icons/sh-512.png',
  'public/sh.svg',
  'public/sh.webmanifest',
  ...art,
].sort()

const STATIC_MODULE_SYNTAX_RE =
  /(?:^|[\r\n;])\s*(?:import\s+(?:[\w*{]|['"])|export\s+(?:\{|default\b|const\b|let\b|var\b|function\b|async\b|class\b|\*))/

const entry = read('dist/index.js')
check(entry.trim() !== '', 'dist/index.js is missing or empty: run npm run build:package')
check(size('dist/index.js') > 0 && size('dist/index.js') < 2 * 1024 * 1024, `dist/index.js is ${size('dist/index.js')} bytes, expected < 2 MiB`)
check(!STATIC_MODULE_SYNTAX_RE.test(entry), 'dist/index.js contains a static import or export statement')
check(entry.includes('page-view@1'), 'dist/index.js must advertise page-view@1')
check(entry.includes('https://sh.fkn.app/'), 'dist/index.js must link to https://sh.fkn.app/')

const workerCode = read('dist/vm.worker.js')
check(workerCode.trim() !== '', 'dist/vm.worker.js is missing or empty')
check(
  size('dist/vm.worker.js') > 0 && size('dist/vm.worker.js') < 4 * 1024 * 1024,
  `dist/vm.worker.js is ${size('dist/vm.worker.js')} bytes, expected < 4 MiB`,
)
check(!STATIC_MODULE_SYNTAX_RE.test(workerCode), 'dist/vm.worker.js contains a static import or export statement')

check(size('dist/LICENSES.txt') > 0, 'dist/LICENSES.txt is missing or empty')
if (signed) {
  check(size('fkn.json') > 0 && size('fkn.json') <= 16384, `fkn.json is ${size('fkn.json')} bytes, expected 1..16384`)
}

const rawPack = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' })
const parsedPack = JSON.parse(rawPack)
const report = Array.isArray(parsedPack) ? parsedPack[0] : Object.values(parsedPack ?? {})[0]
if (!Array.isArray(report?.files)) throw new Error('npm pack --dry-run --json gave no file list')
const packed = report.files.map((file) => file.path).sort()
for (const path of EXPECTED) check(packed.includes(path), `npm pack leaves out ${path}`)
for (const path of packed) check(EXPECTED.includes(path), `npm pack also publishes ${path}`)
check(packed.length <= 100, `npm pack publishes ${packed.length} files, more than 100`)

const depth = (path) => path.split('/').length
const manifestPath = packed
  .filter((path) => /(^|\/)manifest\.json$|\.webmanifest$/.test(path))
  .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))[0]
check(manifestPath === 'public/sh.webmanifest', `the shallowest packed manifest is ${manifestPath}, not public/sh.webmanifest`)
check(size('public/sh.webmanifest') <= 64 * 1024, 'public/sh.webmanifest is over 64 KiB')
const icons = JSON.parse(read('public/sh.webmanifest') || '{}').icons ?? []
check(
  icons.some((icon) => icon.type === 'image/png' && String(icon.purpose ?? 'any').split(/\s+/).includes('any')),
  'public/sh.webmanifest has no PNG icon with purpose any',
)
for (const icon of icons) {
  const path = posix.join('public', icon.src ?? '')
  check(!/^(\/|[a-z][\w+.-]*:)/i.test(icon.src ?? '') && packed.includes(path), `public/sh.webmanifest icon ${icon.src} is not a packed file`)
  check(size(path) <= 256 * 1024, `${path} is over 256 KiB`)
}

for (const path of art) {
  check(packed.includes(path), `fkn store image ${path} is not packed`)
  check(size(path) <= 1024 * 1024, `fkn store image ${path} is over 1 MiB`)
}

const repository = (pkg.repository?.url ?? pkg.repository ?? '').replace(/^git\+/, '').replace(/\.git$/, '')
check(repository === 'https://github.com/banou26/sh', `package.json repository is ${repository || 'unset'}`)
const specifiers = Object.entries({
  ...pkg.dependencies,
  ...pkg.devDependencies,
  ...pkg.optionalDependencies,
  ...pkg.peerDependencies,
})
for (const [name, range] of specifiers) check(!/^(file|link|portal):/.test(range), `dependency ${name}@${range} is local`)

for (const path of [
  'README.md',
  'LICENSE',
  'package.json',
  'public/sh.webmanifest',
  'public/sh.svg',
  'src/page-folder.ts',
  'src/terminal-theme.ts',
  'src/package/agreement.ts',
  'src/package/keys.ts',
  'src/package/protocol.ts',
  'src/package/vm.worker.ts',
  'src/package/index.ts',
  'scripts/build-package.mjs',
  'scripts/unkernel-patch.mjs',
  'scripts/unkernel-linux.patch',
  '.github/workflows/test.yml',
  '.github/workflows/publish-lib.yml',
]) {
  if (existsSync(join(root, path))) {
    check(!/[\u2013\u2014]/.test(read(path)), `${path} contains an em or en dash`)
  }
}

if (failures.length) {
  for (const line of failures) console.error(line)
  process.exit(1)
}
console.log(`${pkg.name}@${pkg.version}: ${packed.length} files ok`)
