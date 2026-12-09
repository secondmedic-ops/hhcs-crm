import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync } from 'node:fs';

// npm run dev = http://localhost:3000. /api (including the live-updates WebSocket) and /webhooks go to the local Worker
// started by RUN-LOCAL-TEST.bat (wrangler dev on :8787). With no Worker running, the app opens the in-browser demo.
// The dev server answers this computer only, and only for localhost / IP addresses (Vite's DNS-rebinding guard):
// to open it from a phone on the office network, run `npm run dev -- --host` and use the PC's IP address.
// (The WhatsApp QR bridge is no longer started from here: QR sessions are disabled, WhatsApp runs through the API.)
const BACKEND = process.env.BACKEND_URL || 'http://127.0.0.1:8787';
export default defineConfig({
  plugins: [react()],
  // Android push (src/lib/push.js) only in an app built with Firebase set up (android/app/google-services.json);
  // without it the push plugin would crash the app. The web build ignores the flag (no native platform).
  define: { __FCM_ENABLED__: JSON.stringify(existsSync('android/app/google-services.json')) },
  // The audio worklet stays a real file: the Content-Security-Policy does not allow data: scripts.
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1500, assetsInlineLimit: (file) => (file.includes('pcm-worklet') ? false : undefined) },
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  server: {
    port: 3000,
    host: 'localhost',
    proxy: { '/api': { target: BACKEND, ws: true, changeOrigin: true }, '/webhooks': { target: BACKEND, changeOrigin: true } },
  },
  preview: { port: 3000 },
});
