import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    // The rules in shared/ are used by both the browser and the server.
    fs: { allow: ['..'] },
    proxy: { '/api': 'http://localhost:3000' },
  },
});
