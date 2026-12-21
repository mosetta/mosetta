import { defineConfig } from 'vitest/config';
import { nativeBundleLoaders, server } from './vitest.deps.mjs';

// Integration project: native vitest files, forks pool (default) — one
// process per file, servers/workerd spawn in beforeAll and die in afterAll. Ports are dynamic
// (harness/freePort.mjs); tests sharing mutable on-disk state live in the separate
// integration-exclusive project (vitest.exclusive.config.mjs), run strictly after this one.
export default defineConfig({
  plugins: [nativeBundleLoaders],
  esbuild: { tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } },
  test: {
    // Use Node for general fixtures. The memory app also exercises workerd on supported hosts.
    env: { MOSETTA_DEV_RUNTIME: process.env.MOSETTA_DEV_RUNTIME ?? 'node' },
    bail: 1,
    server,
    name: 'integration',
    include: ['test/*.test.mjs'],
    globalSetup: './test/harness/workerdSweep.mjs',
    maxConcurrency: 6,
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});
