// Build action: the server facet of the PLATFORM that IS the build isolate.
// The request body is a binary tar container ("sources + lock + tarballs + scan"), the response
// is an artifact manifest with sha256 (shipping the bytes out is an open question of the response
// channel; hashes are enough to PROVE byte equality with a local build).
//
// Engines: the JS wrapper is bundled INTO the monolith; wasm comes via `*.wasm` imports, which the
// build turns into private assets and the runner into declared set modules. All the packaging
// compatibility is FRAMEWORK defaults for monoliths (`plugins/monolithCompat.mjs`) — the
// application has nothing to do here.
//
// TENANT HOOKS go through recomposition: phase 1 sees distro.build.mjs in the sources, BUNDLES it
// with its own engines (without executing!) and answers the RUNNER with a recompose container; the
// runner adds the module to the set and replays the request; phase 2 finds CONFIG_MODULE in the
// SET, imports it (the code became executable through the only legitimate path — composition) and
// builds with hooks.
import {
  buildFromArchive,
  unpackArchive,
  prepareConfigRecompose,
  buildConfigFrom,
  writeTar,
  CONFIG_MODULE,
} from '@distrojs/build/archive';
import { RECOMPOSE_HEADER, RECOMPOSE_MANIFEST_ENTRY, RECOMPOSED_HEADER } from '@distrojs/router/core';
// @ts-expect-error — the esbuild browser build ships no types on this subpath
import * as esbuild from 'esbuild-wasm/esm/browser.min.js';
import { rollup } from '@rollup/browser';
// @ts-expect-error — wasm imports are declared as set modules
import ESBUILD_WASM from 'esbuild-wasm/esbuild.wasm';
// @ts-expect-error — same: the rollup engine bytes (the subpath is opened by the `./dist/*` exports map)
import ROLLUP_WASM from '@rollup/browser/dist/es/bindings_wasm_bg.wasm';

// contract with the framework packaging patch: the declared rollup wasm module goes into a global
// that the patched initialization picks up instead of a URL fetch
(globalThis as Record<string, unknown>).__ROLLUP_WASM__ = ROLLUP_WASM;

// esbuild-wasm initializes once per isolate
let enginePromise: Promise<{ rollup: unknown; transform: unknown; bundle: unknown }> | null = null;
function engineOnce() {
  if (!enginePromise) {
    enginePromise = (async () => {
      await esbuild.initialize({ wasmModule: ESBUILD_WASM, worker: false });
      return {
        rollup,
        transform: (code: string, options: unknown) => esbuild.transform(code, options),
        bundle: (options: unknown) => esbuild.build(options),
      };
    })();
  }
  return enginePromise;
}

// the config from the isolate's SET (phase 2). The specifier is computed — otherwise the
// platform bundler would try to resolve it at its own build time, while the module exists only in
// the runner's composition. `required` — the request was REPLAYED after recomposition: the added
// module must be there, otherwise we fail with a clear reason (asking for recomposition a second
// time is forbidden, hop = 1)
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
        // phase 1: the framework bundles the config (WITHOUT executing) and its wasm — we only
        // package the recomposition request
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

      // @ts-expect-error — the .mjs core has no declarations: the buildConfig type is inferred from the default (null)
      const result = await buildFromArchive(body, { engine, buildConfig });
      const files: Record<string, string> = {};
      const sizes: Record<string, number> = {};
      // Web API only (server-facet convention): sha256 via crypto.subtle
      for (const [rel, content] of result.fs.files as Map<string, string | Uint8Array>) {
        const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
        // the copy pins ArrayBufferLike down to ArrayBuffer — subtle requires a BufferSource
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
