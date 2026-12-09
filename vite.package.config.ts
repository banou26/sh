import { resolve } from 'node:path'

import { defineConfig } from 'vite'

/** The npm package's `main`: fkn.app runs it in an empty sandbox page, so it is one minified ES module with zero imports. */
export default defineConfig({
  publicDir: false,
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
    minify: true,
    lib: {
      entry: resolve(import.meta.dirname, 'src/package/index.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
    },
  },
})
