import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// Le renderer est servi par Vite en dev (devUrl dans tauri.conf.json) et
// embarqué dans le binaire en production. `base: './'` garde des chemins
// relatifs, indispensables derrière le protocole custom de Tauri.
export default defineConfig({
  base: './',
  plugins: [svelte()],
  // Tauri affiche ses propres logs : pas la peine d'effacer la console.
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
