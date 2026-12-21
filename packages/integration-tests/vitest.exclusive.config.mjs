import { defineConfig } from 'vitest/config';
import { nativeBundleLoaders, server } from './vitest.deps.mjs';

// Exclusive integration tests: files sharing mutable on-disk state (fixture sources, mtimes of
// workspace libraries, the editorapp fixture's dist). They must not overlap with ANY other test, so
// the pnpm script runs this project strictly AFTER the main integration project, and files here
// run one at a time (fileParallelism: false). Canonical entry: pnpm scripts — a bare
// `vitest run` would interleave projects. ⚠️ vitest 3.2.7 ignores project-level
// fileParallelism when invoked through the root `projects` list, so the pnpm script also
// passes --no-file-parallelism explicitly; keep both in sync.
export default defineConfig({
  plugins: [nativeBundleLoaders],
  esbuild: { tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } },
  test: {
    env: { MOSETTA_DEV_RUNTIME: process.env.MOSETTA_DEV_RUNTIME ?? 'node' },
    bail: 1,
    server,
    name: 'integration-exclusive',
    include: ['test/exclusive/*.test.mjs'],
    globalSetup: './test/harness/workerdSweep.mjs',
    fileParallelism: false,
    passWithNoTests: true,
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});
