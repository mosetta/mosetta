import { defineConfig } from 'vitest/config';
import { availableParallelism } from 'node:os';

// Worker pools are configured at the root, not per project. Integration files also start builders
// and workerd; leave CPU capacity for those child processes on smaller machines.
const workers = Math.min(6, Math.max(1, Math.floor(availableParallelism() / 4)));

// Projects: fast units + the integration suite + the exclusive integration tests (shared
// on-disk state; the pnpm script runs them strictly after everything else, serialized).
// Canonical entry is the pnpm scripts — a bare `vitest run` would interleave projects.
export default defineConfig({
  test: {
    maxWorkers: workers,
    minWorkers: 1,
    projects: [
      'packages/unit-tests/vitest.config.ts',
      'packages/integration-tests/vitest.config.mjs',
      'packages/integration-tests/vitest.exclusive.config.mjs',
    ],
  },
});
