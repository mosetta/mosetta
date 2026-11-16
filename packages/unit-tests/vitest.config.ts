import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Unit tests live one folder per SOURCE PACKAGE (di/, client/, ...) — pure logic only; anything
// touching workerd/jsdom/build stays in the integration suite (packages/cli/test).
export default defineConfig({
  test: {
    bail: 1,
    name: 'unit',
    environment: 'node',
    include: ['**/*.test.ts'],
    // jest-style globals — the restored suites use bare describe/it/expect
    globals: true,
  },
  resolve: {
    // host modules import the workerd-only entrypoint base class; a stand-in is enough here
    alias: { 'cloudflare:workers': fileURLToPath(new URL('./cloudflareWorkersShim.ts', import.meta.url)) },
  },
  esbuild: {
    // the di decorators are explicit-token (no emitDecoratorMetadata dependency) — esbuild's
    // experimentalDecorators transform is enough
    target: 'es2022',
  },
});
