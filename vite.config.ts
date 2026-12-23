import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: '127.0.0.1', hmr: process.env.GITLOOM_NO_HMR ? false : undefined, watch: { ignored: ['**/target/**', '**/src-tauri/**', '**/crates/**'] } },
  build: { target: ['safari15', 'chrome105'], chunkSizeWarningLimit: 4000 },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'] },
});
