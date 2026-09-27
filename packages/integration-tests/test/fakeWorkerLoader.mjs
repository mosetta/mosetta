// Test double of workerd's Worker Loader binding: composes once per name (like the real one),
// executes the map's `module.js` and calls `module.fetch` with the compose-time env — i.e.
// emulates exactly what the runner's UNIVERSAL GLUE does.
//
// The isolate's module map is written to a fresh temp dir and the entry is imported via a
// file:// URL — so RELATIVE and COMPUTED dynamic sibling imports (`import('./' + name)`, the
// SSR composition path) resolve through the filesystem exactly like workerd's module registry.
// A data: URL cannot do this (no resolution base), and computed specifiers cannot be rewritten
// statically — hence real files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function fakeWorkerLoader(log = []) {
  const isolates = new Map();
  // every composed isolate's env, by name — what a test may assert about what an isolate was given
  const envs = new Map();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-fake-isolates-'));
  let seq = 0;
  return {
    log,
    envs,
    get(name, factory) {
      if (!isolates.has(name)) {
        log.push(name);
        isolates.set(name, (async () => {
          const { modules, env } = await factory();
          envs.set(name, env);
          // one numbered dir per isolate (names carry URLs/colons — unsafe as paths); node's ESM
          // cache is per file URL, so a fresh dir per composition also means fresh evaluation
          const dir = path.join(root, String(seq++));
          for (const [file, code] of Object.entries(modules)) {
            const p = path.join(dir, file);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            // { wasm: ArrayBuffer } — a declared wasm module: write the bytes as-is
            fs.writeFileSync(p, typeof code === 'string' ? code : Buffer.from(code.wasm));
          }
          const { default: module } = await import(pathToFileURL(path.join(dir, 'module.js')).href);
          return {
            async fetch(req) {
              try {
                return await module.fetch(req, env);
              } catch (e) {
                return new Response(
                  JSON.stringify({ error: { code: 'ISOLATE_FAILED', message: String(e?.message ?? e) } }),
                  { status: 500, headers: { 'content-type': 'application/json' } },
                );
              }
            },
          };
        })());
      }
      const p = isolates.get(name);
      return { getEntrypoint: () => ({ fetch: async (req) => (await p).fetch(req) }) };
    },
  };
}
