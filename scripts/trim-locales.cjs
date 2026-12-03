/**
 * electron-builder afterPack : retire les pak de langue Chromium inutiles.
 *
 * L'UI de Vokali est 100 % codée en dur (aucune localisation Chromium), donc
 * sur les 55 langues embarquées par Electron, seule l'anglaise (Chromium
 * lui-même, DevTools) et la française sont gardées. Gain : ~38 Mo décompressés.
 */
const { readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');

const KEEP = new Set(['en-US.pak', 'fr.pak']);

/** @param {import('electron-builder').AfterPackContext} context */
module.exports = async function trimLocales(context) {
  const dir = join(context.appOutDir, 'locales');
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return; // pas de dossier locales (ex. macOS) : rien à faire
  }
  for (const name of entries) {
    if (name.endsWith('.pak') && !KEEP.has(name)) {
      await rm(join(dir, name), { force: true });
    }
  }
};
