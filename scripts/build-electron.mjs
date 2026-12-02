/**
 * Compile le main et le preload Electron (TypeScript strict → CJS).
 *
 * Deux fichiers, aucun watcher : ce script sert à la fois à `npm run build`
 * et au mode dev (où il est relancé par scripts/dev.mjs au changement).
 */
import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: 'external',
  // Electron est une dépendance externe (présent dans node_modules à l'exécution).
  external: ['electron'],
  logLevel: 'info'
};

const results = await Promise.all([
  build({
    ...common,
    entryPoints: ['electron/main.ts'],
    outfile: 'dist-electron/main.cjs'
  }),
  build({
    ...common,
    entryPoints: ['electron/preload.ts'],
    outfile: 'dist-electron/preload.cjs'
  })
]);

console.log(
  'electron main + preload → dist-electron/',
  results.every((r) => r !== undefined) ? 'ok' : 'unknown'
);
