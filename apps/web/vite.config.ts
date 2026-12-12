import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { resolve } from 'node:path'

// The desktop renderer and preload, built for a browser: `electron` is a shim
// whose IPC lands in the browser's own small backend (src/web-backend.ts).
// Run with `--mode web` (package.json does): `hostCan()` reads it.
export default defineConfig({
  root: resolve(__dirname),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@shared': resolve(__dirname, '../../src/shared'),
      '@renderer': resolve(__dirname, '../../src/renderer'),
      electron: resolve(__dirname, 'src/electron-shim.ts'),
    },
  },
  define: {
    // The preload reads SWITCHBOARD_BACKEND_URL; a browser has no environment.
    'process.env': '{}',
  },
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/health': 'http://127.0.0.1:8080',
    },
  },
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
})
