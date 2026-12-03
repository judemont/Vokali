#!/usr/bin/env node
/**
 * BUILD — `tauri build` avec un GStreamer qui tient debout.
 *
 * Deux défauts du bundling Linux, tous les deux côté machine de build :
 *
 * 1. `linuxdeploy-plugin-gstreamer.sh` copie les helpers (gst-plugin-scanner,
 *    gst-ptp-helper) depuis /usr/lib/<arch>-linux-gnu/gstreamer1.0/... — le
 *    chemin Debian. Sur Arch ou Fedora ce dossier n'existe pas : aucun helper
 *    n'est copié, alors que l'AppRun exporte quand même GST_PLUGIN_SCANNER_1_0
 *    vers ce fichier absent. GStreamer warn « External plugin loader failed »
 *    et retombe sur un chargement des plugins dans le process courant.
 *    → on lui passe le bon dossier via GSTREAMER_HELPERS_DIR.
 *
 * 2. Le script copie *tous* les plugins présents sur la machine. Parmi eux
 *    libgstpython.so, qui initialise un interpréteur Python : l'AppRun pointe
 *    PYTHONHOME vers l'AppDir, qui contient libpython mais pas sa bibliothèque
 *    standard → « Fatal Python error: Failed to import encodings module » et le
 *    process meurt. Ce plugin ne sert à rien ici (aucun élément de Vokali n'est
 *    écrit en Python) et il tire 6 Mo de libpython.
 *    → on lui donne un dossier de plugins filtré, via GSTREAMER_PLUGINS_DIR.
 *
 * Le reste des plugins est copié tel quel, sans tri : c'est ce qui garantit que
 * WebKit retrouve exactement ce qu'il demande.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((arg) => arg !== '--');

/** Emplacements connus des plugins GStreamer selon la distribution. */
const CANDIDATES = [
  '/usr/lib/gstreamer-1.0', // Arch
  '/usr/lib/x86_64-linux-gnu/gstreamer-1.0', // Debian/Ubuntu
  '/usr/lib64/gstreamer-1.0', // Fedora
  '/usr/lib/aarch64-linux-gnu/gstreamer-1.0'
];

/** Plugins volontairement écartés du bundle : `libgstpython` (voir en-tête). */
const EXCLUDED = /^libgstpython/;

const env = { ...process.env };

if (process.platform === 'linux') {
  const pluginsDir = CANDIDATES.find(
    (dir) => fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.startsWith('libgst'))
  );
  if (!pluginsDir) {
    console.error("Aucun dossier de plugins GStreamer trouvé — installe gst-plugins-base et gst-plugins-good.");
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

  // Les helpers vivent ailleurs que les plugins sur Debian, dans le même dossier
  // sur Arch : on cherche celui qui contient réellement le scanner, puis on
  // n'en copie que les deux binaires utiles (pas les scripts Python qui traînent
  // dans le même dossier).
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
    console.warn('gst-plugin-scanner introuvable : le bundle se passera du scanner externe.');
  }

  console.log(
    `GStreamer : ${kept} plugins depuis ${pluginsDir}` +
      (excluded ? `, ${excluded} écarté(s)` : '') +
      (helpersDir ? `, helpers depuis ${helpersDir}` : '')
  );
}

const result = spawnSync('npx', ['tauri', 'build', ...args], { cwd: ROOT, stdio: 'inherit', env });
process.exit(result.status ?? 1);
