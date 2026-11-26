import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createModuleLoader } from '@mosetta/runtime/loader';

/**
 * File-backed `@mosetta/runtime/loader` for Node / JSDOM integration tests.
 * Reads factory artifacts from `file://` URLs and evaluates them into the current realm
 * (or an isolated registry object when supplied), replacing the old SystemJS test harness.
 */
export function createFileModuleLoader(opts = {}) {
  // Always ensure a clean global factory map is present, or use an isolated registry per test.
  const isolated = opts.registry ?? Object.create(null);
  return createModuleLoader({
    ...opts,
    registry: isolated,
    loadScript: async (url) => {
      const clean = url.split(/[?#]/)[0];
      const filePath = clean.startsWith('file://') ? fileURLToPath(clean) : clean;
      const code = fs.readFileSync(filePath, 'utf8');
      const prev = globalThis.__mosetta__;
      globalThis.__mosetta__ = isolated;
      try {
        vm.runInThisContext(code, { filename: filePath });
      } finally {
        if (prev === undefined) delete globalThis.__mosetta__;
        else globalThis.__mosetta__ = prev;
      }
    },
  });
}
