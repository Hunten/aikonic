import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { assetFileName, chunkFileName, movePrivateOutput } from './private-build.ts';

// In dev, /api is proxied to the Fastify server. changeOrigin stays false so the Host header matches the
// browser's Origin (the server rejects mutating requests whose Origin host differs from Host).
export default defineConfig({
  plugins: [react(), tailwindcss(), movePrivateOutput()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: `http://127.0.0.1:${process.env.PORT ?? 3000}`, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // The Monetising chunk and its images go to `dist-private/` (served to a site session only): private-build.ts.
    rollupOptions: { output: { chunkFileNames: chunkFileName, assetFileNames: assetFileName } },
  },
});
