// Build action: the server facet of the PLATFORM that IS the build isolate.
// Runs `@mosetta/build` on a single `esbuild-wasm` engine inside workerd.
import {
  buildFromArchive,
  unpackArchive,
  prepareConfigRecompose,
  buildConfigFrom,
  writeTar,
  CONFIG_MODULE,
} from '@mosetta/build/archive';
import { RECOMPOSE_HEADER, RECOMPOSE_MANIFEST_ENTRY, RECOMPOSED_HEADER } from '@mosetta/router/core';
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

async function importedConfig(required: boolean): Promise<unknown | null> {
  const specifier = `./${CONFIG_MODULE}`;
  try {
    return await import(specifier);
  } catch (e) {
    if (required) {
      throw new Error(`recomposition succeeded, but ${CONFIG_MODULE} does not import: ${String((e as Error)?.message ?? e)}`);
    }
    return null;
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const started = Date.now();
    try {
      const body = new Uint8Array(await request.arrayBuffer());
      const engine = await engineOnce();

      const configNs = await importedConfig(request.headers.get(RECOMPOSED_HEADER) === '1');
      let buildConfig = null;
      if (configNs) {
        buildConfig = buildConfigFrom(configNs);
      } else {
        const { manifest, fileSystem } = await unpackArchive(body);
        const prepared = await prepareConfigRecompose({ manifest, fileSystem, engine });
        if (prepared) {
          const modules = [
            { entry: CONFIG_MODULE, name: CONFIG_MODULE, type: 'esModule' },
            ...prepared.wasm.map((w: { name: string }) => ({ entry: w.name, name: w.name, type: 'wasm' })),
          ];
          const payload = writeTar([
            { name: RECOMPOSE_MANIFEST_ENTRY, data: new TextEncoder().encode(JSON.stringify({ modules })) },
            { name: CONFIG_MODULE, data: new TextEncoder().encode(prepared.code) },
            ...prepared.wasm.map((w: { name: string; bytes: Uint8Array }) => ({ name: w.name, data: w.bytes })),
          ]);
          return new Response(payload, {
            status: 200,
            headers: { [RECOMPOSE_HEADER]: '1', 'content-type': 'application/octet-stream' },
          });
        }
      }

      const result = await buildFromArchive(body, { engine, buildConfig });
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
        hooked: buildConfig !== null,
        files,
        sizes,
      });
    } catch (e) {
      return Response.json({ ok: false, error: String((e as Error)?.message ?? e) }, { status: 500 });
    }
  },
};
