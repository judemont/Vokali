/**
 * Mode dev : vite (renderer) + esbuild watch (main/preload) + electron.
 *
 * Un seul process père, trois enfants, un Ctrl+C propre.
 * Le main lit VOKALI_DEV_URL pour charger le serveur Vite au lieu du build.
 */
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const VITE_PORT = 5173;
const DEV_URL = `http://localhost:${VITE_PORT}`;

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: 'external',
  external: ['electron'],
  logLevel: 'silent'
};

const mains = await Promise.all([
  build({
    ...common,
    entryPoints: ['electron/main.ts'],
    outfile: 'dist-electron/main.cjs',
    watch: true
  }),
  build({
    ...common,
    entryPoints: ['electron/preload.ts'],
    outfile: 'dist-electron/preload.cjs',
    watch: true
  })
]);

const vite = spawn('vite', ['--port', String(VITE_PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env }
});

let electron = null;
let restarting = false;

function startElectron() {
  if (electron !== null) return;
  electron = spawn('electron', ['.'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, VOKALI_DEV_URL: DEV_URL }
  });
  electron.on('exit', (code) => {
    electron = null;
    if (code !== 0 && !restarting) {
      // Electron planté (ex. main réécrit au vol) : on le relance une fois.
      restarting = true;
      setTimeout(() => {
        restarting = false;
        startElectron();
      }, 800);
    }
  });
}

// On attend que Vite réponde avant de lancer la fenêtre (sinon page blanche).
const http = await import('node:http');
function waitForVite(attempt = 0) {
  const req = http.get(DEV_URL, (res) => {
    res.resume();
    startElectron();
  });
  req.on('error', () => {
    if (attempt > 60) {
      console.error('vite ne démarre pas — lance `npx vite` à part pour voir l\'erreur');
      process.exit(1);
    }
    setTimeout(() => waitForVite(attempt + 1), 250);
  });
}
waitForVite();

function shutdown() {
  mains.forEach((r) => r.stop?.());
  electron?.kill();
  vite.kill();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
