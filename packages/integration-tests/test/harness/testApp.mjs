import { createMemoryDevRuntime } from '../../../dev-runtime/src/dev-runtime.ts';

/** Use the actual dev request pipeline, including its grant checks and shutdown. */
export function createTestApp({
  isolate = process.env.MOSETTA_DEV_RUNTIME ?? 'node',
  sql = 'sqlite',
  storage = 'memory',
  origin = 'http://app.mosetta.local',
  ...options
} = {}) {
  if (sql !== 'sqlite' || storage !== 'memory') throw new TypeError('Test apps require SQLite in memory');
  return createMemoryDevRuntime({ ...options, origin, engine: isolate });
}
