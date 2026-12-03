#!/usr/bin/env node
/**
 * BUILD — `tauri build` with a GStreamer that holds up.
 *
 * Two Linux bundling defects, both on the build machine side:
 *
 * 1. `linuxdeploy-plugin-gstreamer.sh` copies the helpers (gst-plugin-scanner,
 *    gst-ptp-helper) from /usr/lib/<arch>-linux-gnu/gstreamer1.0/... — the
 *    Debian path. On Arch or Fedora that folder does not exist: no helper
 *    is copied, while AppRun still exports GST_PLUGIN_SCANNER_1_0
 *    toward that missing file. GStreamer warns "External plugin loader failed"
 *    and falls back to loading the plugins in the current process.
 *    → we pass it the right folder via GSTREAMER_HELPERS_DIR.
 *
 * 2. The script copies *every* plugin present on the machine. Among them
 *    libgstpython.so, which initializes a Python interpreter: AppRun points
 *    PYTHONHOME at the AppDir, which contains libpython but not its standard
 *    library → "Fatal Python error: Failed to import encodings module" and the
 *    process dies. That plugin is useless here (no Vokali element is
 *    written in Python) and it pulls 6 MB of libpython.
 *    → we give it a filtered plugin folder, via GSTREAMER_PLUGINS_DIR.
 *
 * The rest of the plugins is copied as-is, without sorting: that is what
 * guarantees WebKit finds exactly what it asks for.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((arg) => arg !== '--');

/** Known GStreamer plugin locations depending on the distribution. */
const CANDIDATES = [
  '/usr/lib/gstreamer-1.0', // Arch
  '/usr/lib/x86_64-linux-gnu/gstreamer-1.0', // Debian/Ubuntu
  '/usr/lib64/gstreamer-1.0', // Fedora
  '/usr/lib/aarch64-linux-gnu/gstreamer-1.0'
];

/** Plugins deliberately kept out of the bundle: `libgstpython` (see header). */
const EXCLUDED = /^libgstpython/;

const env = { ...process.env };

if (process.platform === 'linux') {
  const pluginsDir = CANDIDATES.find(
    (dir) => fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.startsWith('libgst'))
  );
  if (!pluginsDir) {
    console.error("No GStreamer plugin folder found — install gst-plugins-base and gst-plugins-good.");
    process.exit(1);
  }

  const stage = path.join(ROOT, 'src-tauri/target/gst-plugins');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });

  let kept = 0;
  let excluded = 0;
  for (const name of fs.readdirSync(pluginsDir)) {
    const source = path.join(pluginsDir, name);
    if (!fs.statSync(source).isFile()) continue;
    if (EXCLUDED.test(name)) {
      excluded += 1;
      continue;
    }
    fs.symlinkSync(source, path.join(stage, name));
    kept += 1;
  }

  env.GSTREAMER_PLUGINS_DIR = stage;

  // Helpers live elsewhere than the plugins on Debian, in the same folder
  // on Arch: we look for the one that actually contains the scanner, then
  // copy only the two useful binaries out of it (not the Python scripts lying
  // around in that same folder).
  const helperNames = ['gst-plugin-scanner', 'gst-ptp-helper'];
  const helpersDir = CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'gst-plugin-scanner')));
  if (helpersDir) {
    const helperStage = path.join(ROOT, 'src-tauri/target/gst-helpers');
    fs.rmSync(helperStage, { recursive: true, force: true });
    fs.mkdirSync(helperStage, { recursive: true });
    for (const name of helperNames) {
      const source = path.join(helpersDir, name);
      if (fs.existsSync(source)) fs.symlinkSync(source, path.join(helperStage, name));
    }
    env.GSTREAMER_HELPERS_DIR = helperStage;
  } else {
    console.warn('gst-plugin-scanner not found: the bundle will do without the external scanner.');
  }

  console.log(
    `GStreamer: ${kept} plugins from ${pluginsDir}` +
      (excluded ? `, ${excluded} skipped` : '') +
      (helpersDir ? `, helpers from ${helpersDir}` : '')
  );
}

/**
 * Signing of the update artifacts.
 *
 * `createUpdaterArtifacts` makes signing mandatory: without a key, `tauri
 * build` stops. The pair is generated once (`npx tauri signer generate`)
 * and stored outside the repository, in ~/.tauri; we inject it here so that
 * `npm run package` stays a single command. The CI, for its part, receives the
 * key and its password through GitHub secrets.
 */
if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath = path.join(os.homedir(), '.tauri/vokali.key');
  const passwordPath = path.join(os.homedir(), '.tauri/vokali.password');
  if (fs.existsSync(keyPath)) {
    // Tauri accepts the file path for `build` (the contents for `sign`).
    env.TAURI_SIGNING_PRIVATE_KEY = keyPath;
    if (fs.existsSync(passwordPath)) {
      env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = fs.readFileSync(passwordPath, 'utf8').trim();
    }
  } else {
    console.warn(`Signing key missing (${keyPath}): updates will not be installable.`);
  }
}

const result = spawnSync('npx', ['tauri', 'build', ...args], { cwd: ROOT, stdio: 'inherit', env });
process.exit(result.status ?? 1);
