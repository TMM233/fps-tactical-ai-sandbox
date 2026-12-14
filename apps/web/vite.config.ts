import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  base: './',
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: {
    port: 5173,
    host: true,
    fs: {
      allow: [
        fileURLToPath(new URL('../..', import.meta.url)),
      ],
    },
  },
  resolve: {
    dedupe: ['three'],
  },
  optimizeDeps: {
    include: ['three'],
    exclude: ['@sandbox/sim-core', '@sandbox/ai-bots', '@sandbox/lan-server/protocol'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
});
