import { availableParallelism } from 'node:os';
import base from './vitest.config.mjs';

// Units do not launch fixture builders. Keep their pool independent of integration build limits.
export default {
  ...base,
  test: {
    ...base.test,
    maxWorkers: Math.min(6, availableParallelism()),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html'],
      reportsDirectory: 'coverage',
      include: ['packages/*/src/**/*.{ts,tsx,mjs}'],
      exclude: [
        '**/*.d.ts',
        '**/test/**',
        '**/dist/**',
        'packages/integration-tests/**',
        'packages/unit-tests/**',
      ],
    },
  },
};
