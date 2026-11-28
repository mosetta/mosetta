import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Runs both per-package unit tests (`packages/<pkg>/test/**/*.test.ts`) and legacy
// unit suites (`packages/unit-tests/**/*.test.ts`) under a single fast `unit` project.
export default defineConfig({
  test: {
    bail: 1,
    name: 'unit',
    environment: 'node',
    include: [
      'packages/*/test/**/*.test.ts',
      'packages/unit-tests/**/*.test.ts',
    ],
    exclude: [
      'packages/integration-tests/**',
      '**/node_modules/**',
      '**/dist/**',
    ],
    globals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: 'coverage',
      include: ['packages/*/src/**/*.{ts,tsx}'],
      exclude: [
        '**/*.d.ts',
        '**/test/**',
        'packages/integration-tests/**',
        'packages/unit-tests/**',
      ],
    },
  },
  resolve: {
    // Host/cloudflare adapter tests import the workerd-only entrypoint base class; a stand-in is enough here.
    alias: {
      'cloudflare:workers': fileURLToPath(new URL('./packages/unit-tests/cloudflareWorkersShim.ts', import.meta.url)),
    },
  },
  esbuild: {
    target: 'es2022',
  },
});
