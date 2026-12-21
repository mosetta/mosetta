import { defineConfig } from 'vitest/config';
import { availableParallelism, totalmem } from 'node:os';

// Integration files also start builders and workerd. Budget three logical CPUs and
// 4 GiB per concurrent file. Exclusive tests stay serial within each checkout.
const workers = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 3), Math.floor(totalmem() / 2 ** 32)));

// Projects: fast units + the integration suite + the exclusive integration tests (shared
// on-disk state; the pnpm script runs them strictly after everything else, serialized).
// Canonical entry is the pnpm scripts — a bare `vitest run` would interleave projects.
export default defineConfig({
  test: {
    maxWorkers: workers,
    minWorkers: 1,
    projects: [
      'vitest.unit.project.ts',
      'packages/integration-tests/vitest.config.mjs',
      'packages/integration-tests/vitest.exclusive.config.mjs',
    ],
  },
});
