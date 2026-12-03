#!/usr/bin/env node
/**
 * VERSION — one version, three files.
 *
 * `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`
 * must announce the same version: `latest.json` (what the updater reads)
 * takes the one from tauri.conf.json, the binary the one from Cargo.toml. Any
 * drift and the app believes it is up to date forever, or offers the same
 * release again indefinitely.
 *
 *   npm run version:set 3.1.0              write the version into the three files
 *   node scripts/version.mjs --check 3.1.0 fail if any file disagrees
 *   node scripts/version.mjs --check-tag   same, reading TAG (e.g. "v3.1.0")
 *
 * The release workflow runs `--check-tag` before building: a tag pushed
 * without the bump stops there instead of publishing a bundle whose inner
 * version lies about itself.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where the version lives. Each pattern captures everything around the version
 * string, so the file is edited in place: no reformatting, no lost comment.
 */
const FILES = [
  { path: 'package.json', pattern: /("version":\s*")[^"]+(")/ },
  { path: 'src-tauri/Cargo.toml', pattern: /(\[package\][\s\S]*?\nversion = ")[^"]+(")/ },
  { path: 'src-tauri/tauri.conf.json', pattern: /("version":\s*")[^"]+(")/ }
];

const SEMVER = /^\d+\.\d+\.\d+$/;

/**
 * The version each file announces.
 * @returns {{ path: string; version: string }[]}
 */
export function readVersions() {
  return FILES.map(({ path: relative, pattern }) => {
    const content = fs.readFileSync(path.join(ROOT, relative), 'utf8');
    const match = pattern.exec(content);
    if (!match) {
      throw new Error(`no version found in ${relative}`);
    }
    // The whole match is <prefix><version><suffix>; subtract the decorations.
    const prefix = match[1] ?? '';
    const suffix = match[2] ?? '';
    return { path: relative, version: match[0].slice(prefix.length, match[0].length - suffix.length) };
  });
}

/**
 * Writes `next` into the three files.
 * @param {string} next
 */
export function applyVersion(next) {
  if (!SEMVER.test(next)) {
    throw new Error(`not a version: ${next} (expected major.minor.patch)`);
  }
  for (const { path: relative, pattern } of FILES) {
    const file = path.join(ROOT, relative);
    const before = fs.readFileSync(file, 'utf8');
    if (!pattern.test(before)) {
      throw new Error(`no version found in ${relative}`);
    }
    fs.writeFileSync(file, before.replace(pattern, `$1${next}$2`));
  }
}

/**
 * Compares the three files with `expected`.
 * @param {string} expected
 * @param {string} source what the expectation comes from, for the message
 * @returns {number} process exit code
 */
function check(expected, source) {
  if (!SEMVER.test(expected)) {
    console.error(`not a version: "${expected}" (from ${source})`);
    return 1;
  }
  const versions = readVersions();
  const disagree = versions.filter((v) => v.version !== expected);
  const table = versions
    .map(({ path: relative, version }) => {
      const mark = version === expected ? ' ' : '!';
      return `${mark} ${relative.padEnd(28)} ${version.padStart(8)}`;
    })
    .join('\n');
  if (disagree.length === 0) {
    console.log(`${table}\nversion ${expected} matches the three files`);
    return 0;
  }
  console.error(
    `${table}\n\n${source} says ${expected}, but ${String(disagree.length)} file(s) disagree.\n` +
      `Run \`npm run release ${expected}\` before tagging, then push the tag again.`
  );
  return 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const [first, second] = process.argv.slice(2);
  let code;
  if (first === '--check-tag') {
    const tag = second ?? process.env.TAG ?? '';
    code = check(tag.replace(/^v/, ''), `tag ${tag}`);
  } else if (first === '--check') {
    code = check(second ?? '', 'argument');
  } else if (first !== undefined && SEMVER.test(first)) {
    try {
      applyVersion(first);
      console.log(`version → ${first}`);
      code = 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      code = 1;
    }
  } else {
    console.error('usage: npm run version:set <major.minor.patch> | --check <v> | --check-tag [tag]');
    code = 1;
  }
  process.exit(code);
}
