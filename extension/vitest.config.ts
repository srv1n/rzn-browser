import { defineConfig } from 'vitest/config';
import { workTabPolicyRegistry } from './workTabPolicyBuild';

export default defineConfig({
  plugins: [workTabPolicyRegistry()],
  test: {
    // Unit tests only. Playwright e2e specs live under tests/e2e and should be
    // run via `bun x playwright test`.
    passWithNoTests: true,
    exclude: [
      'tests/e2e/**',
      'tests/*.spec.ts',
      'dist/**',
      'node_modules/**',
      // The Firefox spike has its own node_modules; its tests are not ours.
      'firefox/**',
    ],
  },
});
