/**
 * Compile le main et le preload (TypeScript strict → CJS).
 * Plus de worker Whisper : le timing mot par mot vient de LRCLIB.
 */
import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: 'external',
  external: ['electron'],
  logLevel: 'info'
};

const entries = [
  { entryPoints: ['electron/main.ts'], outfile: 'dist-electron/main.cjs' },
  { entryPoints: ['electron/preload.ts'], outfile: 'dist-electron/preload.cjs' }
];

await Promise.all(entries.map((entry) => build({ ...common, ...entry })));
console.log('electron main + preload → dist-electron/ ok');
