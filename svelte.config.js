import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** Standard Svelte + Vite configuration (lets svelte-check see the same setup as the build). */
export default {
  preprocess: vitePreprocess()
};
