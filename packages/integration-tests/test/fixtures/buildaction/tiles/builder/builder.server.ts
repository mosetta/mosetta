// Build action: the server facet of the PLATFORM that IS the build isolate.
// Runs `@mosetta/build` on a single `esbuild-wasm` engine inside workerd.
import { buildFromArchive } from '@mosetta/build/archive';
// @ts-expect-error — the esbuild browser build ships no types on this subpath
import * as esbuild from 'esbuild-wasm/esm/browser.min.js';
// @ts-expect-error — wasm imports are declared as set modules
import ESBUILD_WASM from 'esbuild-wasm/esbuild.wasm';

// esbuild-wasm initializes once per isolate
let enginePromise: Promise<{ transform: unknown; bundle: unknown }> | null = null;
function engineOnce() {
  if (!enginePromise) {
    enginePromise = (async () => {
      await esbuild.initialize({ wasmModule: ESBUILD_WASM, worker: false });
      return {
        transform: (code: string, options: unknown) => esbuild.transform(code, options),
        bundle: (options: unknown) => esbuild.build(options),
      };
    })();
  }
  return enginePromise;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    try {
      const body = new Uint8Array(await request.arrayBuffer());
      const engine = await engineOnce();
      const result = await buildFromArchive(body, { engine });
      const files: Record<string, string> = {};
      const sizes: Record<string, number> = {};
      for (const [rel, content] of result.fs.files as Map<string, string | Uint8Array>) {
        const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).slice().buffer));
        files[rel] = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
        sizes[rel.split('/').pop() as string] = bytes.length;
      }
      return Response.json({
        ok: true,
        ms: Date.now() - started,
        count: result.fs.files.size,
        pages: result.pages.length,
        files,
        sizes,
      });
    } catch (e) {
      return Response.json({ ok: false, error: String((e as Error)?.message ?? e) }, { status: 500 });
    }
  },
};
