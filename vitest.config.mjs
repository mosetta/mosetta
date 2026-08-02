import { defineConfig } from 'vitest/config';

// Projects: fast units + the integration suite + the exclusive integration tests (shared
// on-disk state; the pnpm script runs them strictly after everything else, serialized).
// Canonical entry is the pnpm scripts — a bare `vitest run` would interleave projects.
export default defineConfig({
  test: {
    projects: [
      'packages/unit-tests/vitest.config.ts',
      'packages/integration-tests/vitest.config.mjs',
      'packages/integration-tests/vitest.exclusive.config.mjs',
    ],
  },
});
