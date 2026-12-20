import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The backend is loopback-only; the dev server proxies /api to it. Not PORT:
// launchers set that to the dev server's own port. The backend honors
// PROJECTOR_API_PORT too, so one setting moves both.
const BACKEND_PORT = process.env.PROJECTOR_API_PORT ?? '3003'

/**
 * pdf.js loads some resources by name at run time (src/lib/pdfjs.ts): the
 * standard fonts, the image decoders and the colour profile. They are served
 * at /pdfjs/<dir>/<file> — from node_modules while developing, copied into
 * the build otherwise. (The Adobe CMaps, 1.7 MB for CJK text, are left out.)
 */
function pdfjsAssets(): Plugin {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules', 'pdfjs-dist')
  const DIRS = ['standard_fonts', 'wasm', 'iccs']
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs/', (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '')
        const file = path.join(root, rel)
        if (!DIRS.includes(rel.split('/')[0]) || rel.includes('..') || !existsSync(file) || !statSync(file).isFile()) {
          return next()
        }
        if (file.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm')
        createReadStream(file).pipe(res)
      })
    },
    generateBundle() {
      for (const dir of DIRS) {
        for (const name of readdirSync(path.join(root, dir))) {
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(path.join(root, dir, name)) })
        }
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  server: {
    port: 5174,
    proxy: {
      '/api': { target: `http://127.0.0.1:${BACKEND_PORT}`, changeOrigin: false },
    },
  },
})
