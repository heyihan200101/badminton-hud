import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Serve the MediaPipe and ONNX Runtime WASM runtimes locally (copied from node_modules into public/).
 * `config` runs before the dev server indexes public/, so the files are served on the very first start.
 */
function localRuntimes(): Plugin {
  const copy = (): void => {
    const nm = resolve(import.meta.dirname, 'node_modules')
    const mp = resolve(nm, '@mediapipe/tasks-vision/wasm')
    if (existsSync(mp)) {
      mkdirSync(resolve(import.meta.dirname, 'public/mediapipe-wasm'), { recursive: true })
      cpSync(mp, resolve(import.meta.dirname, 'public/mediapipe-wasm'), { recursive: true })
    }
    const ort = resolve(nm, 'onnxruntime-web/dist')
    if (existsSync(ort)) {
      const dst = resolve(import.meta.dirname, 'public/ort')
      mkdirSync(dst, { recursive: true })
      for (const f of readdirSync(ort)) if (/^ort-wasm.*\.(wasm|mjs)$/.test(f)) cpSync(resolve(ort, f), resolve(dst, f))
    }
  }
  return { name: 'local-runtimes', config: copy, buildStart: copy }
}

// cross-origin isolation enables multi-threaded WASM inference (SharedArrayBuffer)
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

export default defineConfig({
  plugins: [react(), localRuntimes()],
  server: { headers: isolation },
  preview: { headers: isolation },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
})
