import { createReadStream, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'

import { brokerFrameScript } from '@fkn/lib/broker-frame'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

const coiHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const DISTRO_FILE_RE = /^[a-z0-9]+(?:-([0-9a-f]{16}))?\.(?:erofs|ext4)$/

const matchesEtag = (value: string, etag: string): boolean =>
  value.trim() === '*' || value.split(',').some((token) => token.trim().replace(/^W\//, '') === etag)

const createDistroRangeMiddleware = (distrosDir: string) => {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (!pathname.startsWith('/distros/')) {
      next()
      return
    }
    let name = pathname.slice('/distros/'.length)
    try {
      name = decodeURIComponent(name)
    } catch {}
    if (!DISTRO_FILE_RE.test(name)) {
      res.writeHead(404, { ...coiHeaders, 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end(`no distro image ${name}\n`)
      return
    }
    const file = join(distrosDir, name)
    let size = -1
    let mtime = new Date(0)
    try {
      const st = statSync(file)
      if (st.isFile()) {
        size = st.size
        mtime = st.mtime
      }
    } catch {}
    if (size < 0) {
      res.writeHead(404, { ...coiHeaders, 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end(`missing distro image ${name}\n`)
      return
    }
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { ...coiHeaders, allow: 'GET, HEAD', 'cache-control': 'no-store' })
      res.end()
      return
    }
    const etag = `"${size.toString(16)}-${Math.floor(mtime.getTime()).toString(16)}"`
    const headers: Record<string, string> = {
      ...coiHeaders,
      'accept-ranges': 'bytes',
      etag,
      'last-modified': mtime.toUTCString(),
      'content-type': 'application/octet-stream',
      'cache-control': 'no-cache',
    }
    const inm = req.headers['if-none-match']
    if (typeof inm === 'string' && matchesEtag(inm, etag)) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    let status = 200
    let start = 0
    let end = size - 1
    const range = req.headers.range
    const ifRange = req.headers['if-range']
    if (typeof range === 'string' && (!ifRange || (typeof ifRange === 'string' && ifRange.trim() === etag))) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1])
          end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
        } else {
          const suffix = Number(m[2])
          start = suffix === 0 ? size : Math.max(0, size - suffix)
        }
        if (start > end || start >= size) {
          res.writeHead(416, {
            ...coiHeaders,
            'content-range': `bytes */${size}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        status = 206
        headers['content-range'] = `bytes ${start}-${end}/${size}`
      }
    }
    headers['content-length'] = String(end - start + 1)
    res.writeHead(status, headers)
    if (method === 'HEAD' || size === 0) {
      res.end()
      return
    }
    const stream = createReadStream(file, { start, end })
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }
}

const shPlugins = (): Plugin[] => [
  {
    name: 'sh-broker-frame',
    transformIndexHtml: () => [{ tag: 'script', children: brokerFrameScript, injectTo: 'body-prepend' }],
  },
  {
    name: 'sh-distro-range',
    configureServer(server) {
      server.middlewares.use(createDistroRangeMiddleware(resolve('public/distros')))
    },
    configurePreviewServer(server) {
      server.middlewares.use(createDistroRangeMiddleware(resolve('public/distros')))
    },
  },
]

const polyfills = () =>
  nodePolyfills({
    include: ['buffer', 'events', 'process', 'stream'],
    globals: { Buffer: true, global: true, process: true },
    protocolImports: false,
  })

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 4590,
    strictPort: true,
    headers: coiHeaders,
  },
  preview: {
    host: '127.0.0.1',
    port: 4590,
    strictPort: true,
    headers: coiHeaders,
  },
  resolve: {
    dedupe: ['@fkn/lib', 'osra'],
  },
  optimizeDeps: {
    include: ['@fkn/lib', '@fkn/lib/net', '@fkn/lib/dns'],
    exclude: ['unkernel', 'ghostty-web'],
  },
  build: {
    target: 'esnext',
  },
  worker: {
    format: 'es',
    plugins: () => [polyfills()],
  },
  plugins: [...shPlugins(), polyfills()],
})
