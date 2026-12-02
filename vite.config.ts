import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// L'app vit dans Electron : le renderer est servi depuis dist/ (ou le serveur
// Vite en dev). base './' garde les chemins relatifs, ce qui importe quand le
// main charge le fichier via loadFile.
export default defineConfig({
  base: './',
  plugins: [svelte()],
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    outDir: 'dist'
  }
});
