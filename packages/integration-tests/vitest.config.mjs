import { defineConfig } from 'vitest/config';

// Integration project: native vitest files, forks pool (default) — one
// process per file, servers/workerd spawn in beforeAll and die in afterAll. Ports are dynamic
// (harness/freePort.mjs); tests sharing mutable on-disk state live in the separate
// integration-exclusive project (vitest.exclusive.config.mjs), run strictly after this one.
export default defineConfig({
  esbuild: { tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } },
  test: {
    // The general suite runs without native artifacts. Native jobs select workerd explicitly.
    env: { MOSETTA_DEV_RUNTIME: process.env.MOSETTA_DEV_RUNTIME ?? 'node' },
    bail: 1,
    server: { deps: { inline: [/@mosetta\//] } },
    name: 'integration',
    include: ['test/*.test.mjs'],
    globalSetup: './test/harness/workerdSweep.mjs',
    maxConcurrency: 6,
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});
