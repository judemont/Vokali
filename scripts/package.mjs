#!/usr/bin/env node
/**
 * BUILD — `tauri build`, with the update key injected.
 *
 * Linux audio: the AppImage deliberately does NOT bundle the media framework
 * (`bundle.linux.appimage.bundleMediaFramework: false`). The bundled stack
 * (GStreamer 1.20 and its PulseAudio client 15.99, from an old LTS base) was
 * proven broken on a Bluetooth output: `pulsesink` wrote its samples, the
 * stream sat unmuted on the A2DP node, and nothing came out — while the very
 * same flow played fine on the analog sink, and `paplay` (system client) was
 * audible through the very same Bluetooth node. The `.deb` and a local build,
 * which use the distribution's WebKit/GStreamer, never had that problem.
 *
 * The AppImage therefore relies on the system GStreamer plugins, exactly like
 * the `.deb` (which recommends `gstreamer1.0-plugins-base`, `-good`, `-libav`
 * and `gstreamer1.0-pulseaudio`). Any desktop able to run WebKit already has
 * them.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((arg) => arg !== '--');
const env = { ...process.env };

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
