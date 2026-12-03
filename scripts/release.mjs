#!/usr/bin/env node
/**
 * RELEASE — one command from "the code is ready" to "the tag exists".
 *
 *   npm run release 3.1.0
 *   npm run release 3.1.0 -- --dry-run
 *
 * Writes the version into the three files (`scripts/version.mjs`), commits
 * `chore(release): v3.1.0`, then creates the annotated tag that
 * `.github/workflows/release.yml` builds on. The version is never typed twice:
 * the tag name is derived from the same argument.
 *
 * Pushing stays manual. `git push origin main --follow-tags` is printed, not
 * run: it publishes binaries and an update to every installed app.
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyVersion, readVersions } from './version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+$/;

/**
 * Runs git in the repository.
 * @param {string[]} args
 * @returns {string | null} trimmed stdout, or null on failure
 */
function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} message
 * @param {string} [hint]
 * @returns {never}
 */
function fail(message, hint) {
  console.error(`\n${message}`);
  if (hint !== undefined) {
    console.error(`\n${hint}`);
  }
  process.exit(1);
}

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const version = argv.find((arg) => !arg.startsWith('--'));

if (version === undefined || !SEMVER.test(version)) {
  fail(
    'usage: npm run release <major.minor.patch> [-- --dry-run]',
    'The version is what the tag will be: `npm run release 3.1.0` tags v3.1.0.'
  );
}

const tag = `v${version}`;

/* ── preconditions ──────────────────────────────────────────────────────── */

if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') {
  fail('this is not a git repository.');
}

const status = git(['status', '--porcelain']);
if (status === null) {
  fail('could not read the repository status.');
}
if (status !== '') {
  fail(
    'the working tree has uncommitted changes.',
    'Commit or stash them first: the release commit must contain the version bump only.'
  );
}

const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main') {
  fail(
    `releases are cut from main, not from "${branch ?? 'unknown'}".`,
    'The tag CI builds must point at a commit that is on main.'
  );
}

if (git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]) !== null) {
  fail(`tag ${tag} already exists.`, `If it was a mistake: git tag -d ${tag}`);
}

const current = readVersions();
const upToDate = current.every((entry) => entry.version === version);

/* ── plan ───────────────────────────────────────────────────────────────── */

console.log(`release ${version} (tag ${tag})`);
if (upToDate) {
  console.log('  version files: already at this version, nothing to bump');
} else {
  for (const { path: relative, version: before } of current) {
    console.log(`  ${relative}: ${before} → ${version}`);
  }
  console.log(`  commit: chore(release): ${tag}`);
}
console.log(`  tag:    ${tag} (annotated, "Vokali ${version}")`);

if (dryRun) {
  console.log('\ndry run — nothing was written.');
  process.exit(0);
}

/* ── apply ──────────────────────────────────────────────────────────────── */

if (!upToDate) {
  try {
    applyVersion(version);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  const staged = current.map((entry) => entry.path);
  if (git(['add', ...staged]) === null) {
    fail('could not stage the version files.', `Undo with: git checkout -- ${staged.join(' ')}`);
  }
  if (git(['commit', '-m', `chore(release): ${tag}`]) === null) {
    fail(
      'the release commit failed.',
      `The version files are modified but not committed. Undo with: git checkout -- ${staged.join(' ')}`
    );
  }
}

if (git(['tag', '-a', tag, '-m', `Vokali ${version}`]) === null) {
  fail(`could not create the tag ${tag}.`);
}

console.log(`\ntag ${tag} created.`);
console.log('Publish when ready:\n');
console.log('  git push origin main --follow-tags\n');
console.log('That pushes the commit and the tag; the tag starts .github/workflows/release.yml,');
console.log('which opens a DRAFT release. Publishing the draft is the last gesture.');
