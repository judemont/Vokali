#!/usr/bin/env node
/**
 * Point git at the repository's hooks (`.githooks/`), so commit messages are
 * checked here too — not just by whatever CI may run later.
 *
 * npm runs this on `npm install`. It must never fail an install: a checkout
 * without `.git`, or a machine without git, simply has nothing to configure.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!fs.existsSync(path.join(ROOT, '.git'))) process.exit(0);

try {
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: ROOT, stdio: 'ignore' });
} catch {
  // No git on this machine: the hook stays inactive, nothing else to do.
}
