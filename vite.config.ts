import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// The renderer is served by Vite in dev (devUrl in tauri.conf.json) and
// embedded in the binary in production. `base: './'` keeps paths
// relative, which is essential behind Tauri's custom protocol.
export default defineConfig({
  base: './',
  plugins: [svelte()],
  // Tauri prints its own logs: no point in clearing the console.
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] }
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    outDir: 'dist'
  }
});
