import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    // The rules in shared/ are used by both the browser and the server.
    fs: { allow: ['..'] },
    // The Host header is kept, so the server sees that the request comes from its own page.
    proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: false } },
  },
});
