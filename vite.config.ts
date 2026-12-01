import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// base './' keeps the build deployable at any path (subdirectories, local
// servers). In production the download server also serves this build.
export default defineConfig({
  base: './',
  plugins: [svelte()],
  // In dev, the frontend runs on Vite's port and proxies the PHP endpoints to
  // the direct-file PHP server (npm run dev:server → php -S -t server).
  server: {
    proxy: {
      '/api': 'http://localhost:8787'
    }
  },
  build: {
    target: 'es2020',
    cssCodeSplit: false
  }
});
