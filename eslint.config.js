'use strict';
const js = require('@eslint/js');

module.exports = [
  { ignores: ['node_modules/**', 'data/**', 'data /**', 'test-results/**', 'worktrees/**', 'docs/qa/**'] },
  js.configs.recommended,
  {
    files: ['core/**/*.js', 'bin/**/*.js', 'mcp/**/*.js', 'scripts/**/*.js', 'tests/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: {
        process: 'readonly', console: 'readonly', Buffer: 'readonly',
        __dirname: 'readonly', require: 'readonly', module: 'writable',
        setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly',
        clearInterval: 'readonly', fetch: 'readonly', AbortSignal: 'readonly',
        AbortController: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly'
      }
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-fallthrough': 'error',
      'no-dupe-keys': 'error',
      'no-redeclare': 'error',
      'no-constant-condition': 'warn',
      // mcp.js strips ANSI escape sequences from CLI output on purpose.
      'no-control-regex': 'off'
    }
  },
  {
    files: ['web/**/*.js', 'tests/*.spec.js', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: {
        window: 'readonly', document: 'readonly', localStorage: 'readonly',
        fetch: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
        setInterval: 'readonly', clearInterval: 'readonly', console: 'readonly',
        AbortController: 'readonly', AbortSignal: 'readonly', Image: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
        ResizeObserver: 'readonly', EventSource: 'readonly', navigator: 'readonly',
        CSS: 'readonly', CustomEvent: 'readonly', performance: 'readonly',
        URL: 'readonly', URLSearchParams: 'readonly', Blob: 'readonly', getComputedStyle: 'readonly',
        alert: 'readonly', confirm: 'readonly', prompt: 'readonly',
        module: 'writable', require: 'readonly', process: 'readonly',
        __dirname: 'readonly', Buffer: 'readonly'
      }
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-undef': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  }
];
