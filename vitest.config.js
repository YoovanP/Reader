import { defineConfig } from 'vitest/config';

/**
 * Vitest owns tests/unit only. The pre-existing suites in test/ run under the
 * built-in node:test runner (`npm test`) and must never be collected here.
 */
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.{test,spec}.{js,mjs}'],
    exclude: ['**/node_modules/**', '**/.npm-cache/**', '**/dist/**', 'test/**', 'tests/e2e/**'],
    environment: 'node',
    passWithNoTests: true,
  },
});
