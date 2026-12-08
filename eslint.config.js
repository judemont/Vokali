import js from '@eslint/js';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';
import svelteConfig from './svelte.config.js';

/**
 * ESLint flat configuration.
 *
 * Two layers:
 *  - `strictTypeChecked` + `stylisticTypeChecked` from typescript-eslint: every
 *    rule that can exploit the type checker is on, and violations are errors.
 *  - a handful of extra rules below for the things the presets leave to taste
 *    (equality, shadowing, console output, exhaustive switches).
 *
 * Rules are never downgraded to `warn`: a warning is a rule nobody fixes. If a
 * rule cannot be honoured, it is disabled with a written reason instead.
 */
export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'src-tauri/target/**',
      'src-tauri/gen/**',
      // Presentation site: plain HTML/CSS/JS, not part of the app build.
      'website/**'
    ]
  },

  // A suppression that no longer suppresses anything is dead instruction.
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  js.configs.recommended,

  // Renderer code runs in the browser (WebView); build scripts run in Node.
  {
    files: ['src/**'],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ['scripts/**', '*.config.js', '*.mjs'],
    languageOptions: { globals: globals.node }
  },

  // Everything type-aware. `projectService` resolves each file through
  // tsconfig.json, including the <script> blocks of Svelte components.
  {
    files: ['**/*.ts', '**/*.svelte'],
    extends: [
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.svelte']
      }
    },
    rules: {
      // Typed `===` everywhere; no implicit conversion surprises.
      eqeqeq: ['error', 'always', { null: 'ignore' }],

      // A shadowed name is almost always a copy-paste bug in audio/graphics code
      // where `i`, `t`, `dt`, `x`, `y` reach far beyond their block.
      '@typescript-eslint/no-shadow': 'error',

      // Switches over enums (download stages, UI phases) must be exhaustive.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',

      // The app ships without a console; logging goes through the UI.
      'no-console': 'error',
      'no-debugger': 'error',
      'no-alert': 'error',

      // Declarations we never reassign are constants.
      'prefer-const': ['error', { destructuring: 'all' }],
      'no-var': 'error',

      // Braces on every block: WebGL setup code is dense enough as it is.
      curly: ['error', 'all'],

      // Imports that only carry types must not survive the bundler.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' }
      ]
    }
  },

  ...svelte.configs.recommended,
  {
    files: ['**/*.svelte'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        svelteConfig
      }
    },
    rules: {
      // In a rune, a bare read is not a no-op: it registers the dependency that
      // makes the effect re-run. `$effect(() => { void boost; fitLine(); })` is
      // the documented idiom, so the rule's premise ("the value is unused")
      // does not hold inside `.svelte` files.
      '@typescript-eslint/no-meaningless-void-operator': 'off'
    }
  }
);
