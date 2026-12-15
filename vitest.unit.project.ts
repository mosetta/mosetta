import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Runs both per-package unit tests (`packages/<pkg>/test/**/*.test.ts`) and legacy
// unit suites (`packages/unit-tests/**/*.test.ts`) under a single fast `unit` project.
export default defineConfig({
  test: {
    bail: 1,
    name: 'unit',
    // Published Mosetta modules ship TS, TSX and decorators. Transform them alongside the consumer.
    server: { deps: { inline: [/@mosetta\//] } },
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
    // Exercise the released kits against this checkout's UI providers and schema helpers.
    // The integration builds and each kit's own CI resolve the unmodified npm closure.
    alias: [
      ...['ui', 'server-action', 'identity', 'content', 'stores', 'settings', 'react', 'core', 'di', 'runtime'].flatMap((name) => {
        const base = new URL('./packages/' + name + '/', import.meta.url);
        const pkg = JSON.parse(readFileSync(new URL('package.json', base), 'utf8'));
        return Object.entries(pkg.exports as Record<string, string>)
          .filter(([, file]) => typeof file === 'string')
          .map(([subpath, file]) => ({
            find: new RegExp('^@mosetta/' + name + subpath.slice(1).replaceAll('.', '\\.') + '$'),
            replacement: fileURLToPath(new URL(file, base)),
          }));
      }),
      { find: 'cloudflare:workers', replacement: fileURLToPath(new URL('./packages/unit-tests/cloudflareWorkersShim.ts', import.meta.url)) },
    ],
  },
  esbuild: {
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    target: 'es2022',
    jsx: 'automatic',
  },
});
