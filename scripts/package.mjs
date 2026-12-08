#!/usr/bin/env node
/**
 * BUILD — `tauri build`, then a Linux AppImage that does NOT bundle WebKit.
 *
 * Why the AppImage must not carry its own WebKit/GStreamer:
 *
 * The bundled stack (WebKit 2.46 and GStreamer 1.20 with its PulseAudio client
 * 15.99, all from an old LTS base) was proven broken on a Bluetooth output:
 * `pulsesink` wrote its samples, the stream sat unmuted on the A2DP node, and
 * nothing came out — while the same flow played fine on the analog sink, and
 * `paplay` (system client) was audible through the very same Bluetooth node.
 * A local build, using the distribution's WebKit and GStreamer, never had that
 * problem. The same bundle also produced visible artefacts around large glyphs
 * and ran slower than a system-WebKit build.
 *
 * Consequences, accepted on purpose:
 *   • the AppImage now requires `webkit2gtk-4.1` and the GStreamer plugins
 *     (the `.deb` already recommends them, the README lists them);
 *   • it shrinks from ~165 MB to ~20 MB, and WebKit security fixes come from
 *     the distribution instead of from a new release of this app.
 *
 * Tauri's bundler has no knob for excluding a library (linuxdeploy copies
 * everything the binary needs), so the AppDir is pruned after the build and the
 * AppImage is rebuilt with the very tools Tauri downloaded for that purpose:
 * the update signature is regenerated, and the result is smoke-tested with
 * `--selftest` before anything else happens.
 *
 * `npm run tauri` points here too, so the CI (tauri-action) goes through this
 * script without any workflow change: it runs `npm run tauri build -- --bundles`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** `tauri-action` invokes `npm run tauri build …`: the leading verb is ours. */
const args = process.argv.slice(2).filter((arg) => arg !== '--');
if (args[0] === 'build') {
  args.shift();
}

const env = { ...process.env };

const APPIMAGE_DIR = path.join(ROOT, 'src-tauri/target/release/bundle/appimage');
const APPDIR = path.join(APPIMAGE_DIR, 'Vokali.AppDir');
const TOOLS = path.join(APPIMAGE_DIR, 'tools');

/**
 * What the distribution must provide at runtime: WebKit's libraries, its
 * injected bundle (the code that runs inside WebKit processes) and the helper
 * processes themselves.
 */
const PRUNED = [
  /^libwebkit2gtk-4\.1\.so/,
  /^libjavascriptcoregtk-4\.1\.so/,
  /^libWPEWebKit.*\.so/,
  /^libwebkit2gtkinjectedbundle\.so/,
  /^WebKit(Web|Network|GPU)Process$/
];

/** Paths pruned as a whole (WebKit's injected bundle lives in these). */
const PRUNED_DIRS = [/^webkit2gtk-4\.1$/, /^wpe-webkit.*$/];

/**
 * Removes WebKit from the AppDir. Returns the number of entries dropped.
 * Symlinks are dropped by name too: linuxdeploy makes heavy use of them.
 */
function pruneWebkit(dir) {
  if (!fs.existsSync(dir)) {
    return 0;
  }
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNED_DIRS.some((pattern) => pattern.test(entry.name))) {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
        continue;
      }
      removed += pruneWebkit(full);
      continue;
    }
    if (PRUNED.some((pattern) => pattern.test(entry.name))) {
      fs.rmSync(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}

/** Every leftover WebKit artifact under the AppDir (empty = success). */
function webkitLeftovers(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (PRUNED.some((pattern) => pattern.test(entry.name))) {
        found.push(path.relative(APPDIR, full));
      }
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };
  if (fs.existsSync(dir)) {
    walk(dir);
  }
  return found;
}

function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/**
 * The Tauri CLI, called through its JavaScript entry point rather than `npx`:
 * on Windows `npx` is a `.cmd`, which Node refuses to spawn without a shell.
 * This runs the very same binary on every platform.
 */
const TAURI_CLI = path.join(ROOT, 'node_modules/@tauri-apps/cli/tauri.js');

function tauri(...cliArgs) {
  run(process.execPath, [TAURI_CLI, ...cliArgs]);
}

/** Runs a command, echoing it; throws with the exit code on failure. */
function run(command, commandArgs, options = {}) {
  console.log(`$ ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? ROOT,
    stdio: 'inherit',
    env: options.env ?? env
  });
  if (result.status !== 0) {
    throw new Error(`${command} exited with ${String(result.status ?? result.signal)}`);
  }
}

/**
 * Signing of the update artifacts.
 *
 * `createUpdaterArtifacts` makes signing mandatory: without a key, `tauri
 * build` stops. The pair is generated once (`npx tauri signer generate`) and
 * stored outside the repository, in ~/.tauri; we inject it here so that
 * `npm run package` stays a single command. The CI receives the key and its
 * password through GitHub secrets.
 */
if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath = path.join(os.homedir(), '.tauri/vokali.key');
  const passwordPath = path.join(os.homedir(), '.tauri/vokali.password');
  if (fs.existsSync(keyPath)) {
    // The variable holds the key itself, not its path: `tauri signer sign`
    // base64-decodes it and rejects a filename.
    env.TAURI_SIGNING_PRIVATE_KEY = fs.readFileSync(keyPath, 'utf8').trim();
    if (fs.existsSync(passwordPath)) {
      env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = fs.readFileSync(passwordPath, 'utf8').trim();
    }
  } else {
    console.warn(`Signing key missing (${keyPath}): updates will not be installable.`);
  }
}

/* ── 1. the normal Tauri build (frontend, binary, .deb, AppImage) ─────────── */

tauri('build', ...args);

/* ── 2. the AppImage, rebuilt without WebKit ─────────────────────────────── */

const bundleDir = path.join(ROOT, 'src-tauri/target/release/bundle');
const produced = fs.existsSync(APPIMAGE_DIR)
  ? fs.readdirSync(APPIMAGE_DIR).filter((name) => name.endsWith('.AppImage'))
  : [];

if (produced.length === 0) {
  console.log('No AppImage produced (bundle not requested): nothing to prune.');
  process.exit(0);
}

// The AppDir and the repackaging tool are left behind by the bundler; without
// them we cannot do the surgery, and shipping a WebKit-carrying AppImage would
// silently reintroduce the Bluetooth bug.
if (!fs.existsSync(APPDIR) || !fs.existsSync(TOOLS)) {
  console.error(
    'The AppImage was built but its AppDir/tools are missing: cannot strip WebKit.\n' +
      'Refusing to ship an AppImage that carries an outdated WebKit.'
  );
  process.exit(1);
}

const appImage = path.join(APPIMAGE_DIR, produced[0]);
const before = fs.statSync(appImage).size;

const removed = pruneWebkit(path.join(APPDIR, 'usr'));
console.log(`WebKit stripped from the AppDir: ${String(removed)} entries`);

const remaining = webkitLeftovers(path.join(APPDIR, 'usr'));
if (remaining.length > 0) {
  console.error(`WebKit is still in the AppDir (${remaining.join(', ')}): aborting.`);
  process.exit(1);
}

// Same tools Tauri used: the AppImage plugin wraps appimagetool + the runtime.
const plugin = path.join(TOOLS, 'linuxdeploy-plugin-appimage.AppImage');
const workDir = path.join(bundleDir, 'appimage-repack');
fs.rmSync(workDir, { recursive: true, force: true });
fs.mkdirSync(workDir, { recursive: true });

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
const appVersion = config.version;
run(
  plugin,
  [`--appdir=${APPDIR}`],
  {
    cwd: workDir,
    env: { ...env, ARCH: 'x86_64', LINUXDEPLOY_OUTPUT_VERSION: appVersion }
  }
);

const repacked = fs
  .readdirSync(workDir)
  .filter((name) => name.endsWith('.AppImage'))
  .map((name) => path.join(workDir, name))[0];
if (repacked === undefined) {
  console.error('The repackaged AppImage is missing: aborting.');
  process.exit(1);
}

// Replace Tauri's AppImage, then redo the signature: the updater verifies it.
fs.rmSync(`${appImage}.sig`, { force: true });
fs.renameSync(repacked, appImage);
tauri('signer', 'sign', '--app-version', appVersion, appImage);

const after = fs.statSync(appImage).size;
console.log(`AppImage: ${mib(before)} → ${mib(after)} (WebKit now comes from the system)`);

/* ── 3. smoke test: does it still start without its own WebKit? ──────────── */

// `--selftest` runs without a display (see selftest.rs); the extract-and-run
// flag avoids needing FUSE on a build machine.
const smoke = spawnSync(appImage, ['--selftest'], {
  stdio: 'inherit',
  env: { ...env, APPIMAGE_EXTRACT_AND_RUN: '1' }
});
if (smoke.status !== 0) {
  console.error(
    `The stripped AppImage failed its self-test (exit ${String(smoke.status ?? smoke.signal)}).\n` +
      'Is webkit2gtk-4.1 installed on this machine?'
  );
  process.exit(1);
}
console.log('Stripped AppImage: self-test OK.');
