import { availableParallelism } from 'node:os';
import base from './vitest.config.mjs';

// Units do not launch fixture builders. Keep their pool independent of integration build limits.
export default {
  ...base,
  test: {
    ...base.test,
    maxWorkers: Math.min(6, availableParallelism()),
  },
};
