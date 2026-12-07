import js from '@eslint/js';
import globals from 'globals';

const browserRules = {
  eqeqeq: 'error',
  'no-alert': 'error',
  'no-var': 'error',
  'prefer-const': 'error',
  'no-unused-vars': ['error', { caughtErrorsIgnorePattern: '^_' }],
};

export default [
  {
    ignores: ['.npm-cache/', 'coverage/', 'playwright-report/', 'test-results/', 'blob-report/'],
  },
  js.configs.recommended,
  {
    files: ['src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.browser, pdfjsLib: 'readonly', JSZip: 'readonly', ePub: 'readonly' },
    },
    rules: browserRules,
  },
  {
    files: ['service-worker.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: globals.serviceworker },
    rules: browserRules,
  },
  {
    files: ['scripts/**/*.mjs', 'test/**/*.mjs', '*.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['tests/**/*.{js,mjs}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
  {
    // The Wave 2 bootstrap replaces the legacy assignments and UI dialogs.
    files: ['src/main.js'],
    rules: {
      'no-alert': 'off',
      'no-unused-vars': [
        'error',
        { caughtErrorsIgnorePattern: '^_', varsIgnorePattern: '^readerArea$' },
      ],
      'no-useless-assignment': 'off',
    },
  },
  {
    // Normalize control characters in decoded binary-like input.
    files: ['src/parser/text.js'],
    rules: { 'no-control-regex': 'off' },
  },
  {
    // The parser audit owns these existing PDF text reconstruction expressions.
    files: ['src/parser/pdf.js'],
    rules: { 'no-useless-assignment': 'off', 'no-useless-escape': 'off' },
  },
  {
    // The URL normalization policy detects explicit control characters.
    // src/ai/slopify.js applies the same link policy to AI reader markup.
    files: ['src/utils/html.js', 'src/ai/slopify.js'],
    rules: { 'no-control-regex': 'off' },
  },
  {
    // Wave 1 replaces the legacy CORS error with catalog error handling.
    files: ['src/sources/manager.js'],
    rules: { 'preserve-caught-error': 'off' },
  },
];
