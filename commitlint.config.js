/**
 * Conventional Commits — the single source of truth for the message format.
 *
 * Used by `scripts/lint-commits.mjs` in CI (pull request commits, pull request
 * title, pushes to main) and by `.githooks/commit-msg` locally. If a rule
 * changes here, the hook's fallback text (used on a checkout without
 * `node_modules`) has to follow.
 *
 *   <type>(<scope>)!: <description>
 *
 *   feat fix docs style refactor perf test build ci chore revert
 */
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Spelled out rather than inherited: the list is what the hook tells the
    // author to use, and it must not drift with a preset update.
    'type-enum': [
      2,
      'always',
      ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert']
    ],
    // `ci(release.yml)`, `source.rs`… dots and slashes are legitimate scopes.
    'scope-case': [2, 'always', 'lower-case'],
    // 100 characters is the width of a git log line in a split terminal.
    'header-max-length': [2, 'always', 100]
  }
};
