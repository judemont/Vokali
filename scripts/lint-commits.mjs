#!/usr/bin/env node
/**
 * COMMIT LINT — check commit messages against `commitlint.config.js`.
 *
 * The local `commit-msg` hook catches this at authoring time; this exists for
 * everything the hook cannot see: a commit made with `--no-verify`, a
 * contribution made without the hooks installed, or a pull request title that
 * becomes the squash-merge commit.
 *
 *   node scripts/lint-commits.mjs                      # the tip (HEAD)
 *   node scripts/lint-commits.mjs origin/main..HEAD    # a range, git syntax
 *   node scripts/lint-commits.mjs --message "feat(x): y"
 *
 * Exits 1 if any message does not conform, listing every problem.
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import lint from '@commitlint/lint';
import load from '@commitlint/load';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ZERO_SHA = /^0+$/;

/**
 * Commit messages of `range`, oldest first.
 * @param {string | undefined} range
 * @returns {{ sha: string; message: string }[] | null} null when git refuses the range
 */
function commitsIn(range) {
  const args = ['log', '--format=%H%x1f%B%x1e', '--no-merges', ...(range ? [range] : ['-1'])];
  let out;
  try {
    out = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  } catch {
    return null;
  }
  return out
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk !== '')
    .map((chunk) => {
      const [sha = '', ...rest] = chunk.split('\x1f');
      return { sha: sha.slice(0, 8), message: rest.join('\x1f').trim() };
    });
}

// An empty repository has nothing to judge: say so instead of blaming the CLI.
try {
  execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: ROOT, stdio: 'ignore' });
} catch {
  console.log('no commit to check');
  process.exit(0);
}

const args = process.argv.slice(2);
const messageFlag = args.indexOf('--message');

/** @type {{ sha: string; message: string }[]} */
let entries;
if (messageFlag !== -1) {
  const message = (args[messageFlag + 1] ?? '').trim();
  // An empty title is nothing to check, not a violation.
  entries = message === '' ? [] : [{ sha: '(title)', message }];
} else {
  let range = args.find((arg) => !arg.startsWith('--'));
  // A brand-new branch reports an all-zero "before" commit: git has no range
  // to walk, so the tip is the only commit to judge.
  if (range !== undefined) {
    const from = range.split('..')[0] ?? '';
    if (ZERO_SHA.test(from)) {
      range = undefined;
    }
  }
  const found = commitsIn(range);
  if (found === null) {
    console.error(`git log failed for "${range ?? 'HEAD'}" — is the history fetched?`);
    process.exit(1);
  }
  entries = found;
}

if (entries.length === 0) {
  console.log('no commit to check');
  process.exit(0);
}

const config = await load({}, { cwd: ROOT });
const options = {
  defaultIgnores: config.defaultIgnores,
  ignores: config.ignores,
  parserOpts: config.parserPreset?.parserOpts
};

let failures = 0;
for (const entry of entries) {
  const result = await lint(entry.message, config.rules, options);
  const subject = entry.message.split('\n')[0] ?? '';
  if (result.valid) {
    console.log(`ok    ${entry.sha}  ${subject}`);
    continue;
  }
  failures += 1;
  console.error(`fail  ${entry.sha}  ${subject}`);
  for (const problem of result.errors) {
    console.error(`        ${problem.message}`);
  }
}

if (failures > 0) {
  console.error(
    `\n${String(failures)} message(s) are not Conventional Commits.\n` +
      'Expected: <type>(<scope>): <description>\n' +
      'Types:    feat fix docs style refactor perf test build ci chore revert\n' +
      'Details:  commitlint.config.js'
  );
  process.exit(1);
}
console.log(`${String(entries.length)} commit message(s) ok`);
