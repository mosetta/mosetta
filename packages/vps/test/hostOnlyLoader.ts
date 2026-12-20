import { vi } from 'vitest';
import type { IVpsWorkerLoader } from '../src/vpsTypes';

/** Host-only requests must never start guest code. */
export function hostOnlyLoader() {
  return {
    get: vi.fn<IVpsWorkerLoader['get']>((name) => {
      throw new Error('Unexpected guest worker ' + name);
    }),
    dispose: vi.fn(),
  } satisfies IVpsWorkerLoader;
}
