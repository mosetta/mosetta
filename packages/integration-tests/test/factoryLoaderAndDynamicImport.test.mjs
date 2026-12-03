// Factory module loader acceptance suite:
//  1. Passive factory artifacts (`globalThis.__mosetta__[id] = [fn, deps]`) are order-independent
//     (can register BEFORE the loader is created).
//  2. Genuine lazy dynamic `import('external')` is rewritten via AST (`acorn`) to `__meta.import(...)`,
//     kept OUT of eager `deps` and HTML `<link rel="preload">`, included in `lazyDependencies` and
//     `envelope.catalog`, and fetched on demand at runtime.
//  3. Native browser SRI (`script.integrity` + `crossOrigin = 'anonymous'`) is set by the browser
//     script loader whenever the catalog provides an integrity hash.
//  4. Byte-for-byte determinism between native `esbuild` and `esbuild-wasm` (identical SHA-256).
import crypto from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { createModuleLoader, createBrowserScriptLoader } from '@mosetta/runtime/loader';
import { collectBrowserBoot, mosaicTileSlice, tileDescriptorsOf } from '../../server/src/scriptEntries';
import { buildInMemory } from './harness/memoryApp.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('esbuild factory toolchain, dynamic import(), native SRI, WASM parity', () => {
  it('order-independent passive registration + cross-artifact live bindings', async () => {
    const registry = Object.create(null);
    // Simulate scripts executing BEFORE any loader exists
    registry['t@0.0.1/a/component'] = [
      (_req, exports) => {
        let count = 1;
        Object.defineProperty(exports, '__esModule', { value: true });
        Object.defineProperty(exports, 'count', { enumerable: true, get: () => count });
        Object.defineProperty(exports, 'inc', { enumerable: true, value: () => { count += 1; } });
      },
      [],
    ];
    registry['t@0.0.1/b/component'] = [
      (req, exports) => {
        const a = req('t@0.0.1/a/component');
        exports.__esModule = true;
        exports.run = () => {
          const before = a.count;
          a.inc();
          return [before, a.count];
        };
      },
      ['t@0.0.1/a/component'],
    ];

    const loader = createModuleLoader({ base: 'https://cdn.test/', registry });
    const b = await loader.import('t@0.0.1/b/component');
    expect(b.run()).toEqual([1, 2]);
  });

  it('dynamic import("external") stays out of eager deps/preloads, ships in lazyDependencies & catalog slice, and loads on demand', async () => {
    const built = await buildInMemory({
      'tiles/lazyhost/lazyhost.component.tsx': [
        "import { defineComponentSide } from '@mosetta/react';",
        'export const loadTar = async () => {',
        "  const mod = await import('@mosetta/tar');",
        '  return typeof mod.writeTar;',
        '};',
        'export default defineComponentSide({ Component: () => <div>ok</div> });',
      ].join('\n'),
    }, { brand: 'dynfx', mode: 'production' });

    const ID = 'dynfx@0.0.1/lazyhost/component';
    const catalogArr = readThreeTierCatalogFromMemFs(built.fs, 'public');
    const catalog = tileDescriptorsOf(catalogArr);
    const tileDesc = catalog[ID];
    expect(tileDesc, 'tile descriptor emitted').toBeTruthy();

    const tarId = tileDesc.lazyDependencies?.find((d) => d.startsWith('deps/@mosetta/tar@'));
    expect(tarId, '@mosetta/tar recorded in lazyDependencies').toBeTruthy();
    expect(tileDesc.dependencies.some((d) => d.startsWith('deps/@mosetta/tar@')), '@mosetta/tar NOT in eager dependencies').toBe(false);
    expect(catalog[tarId], '@mosetta/tar artifact built into the catalog').toBeTruthy();

    const tileCode = built.fs.get('public/dynfx@0.0.1/lazyhost/lazyhost.component.js');
    expect(tileCode.includes('__meta.import('), 'ImportExpression rewritten to __meta.import(...)').toBe(true);
    expect(tileCode.includes(`__meta.import("${tarId}")`), 'specifier rewritten to full-id').toBe(true);
    expect(tileCode.endsWith('];\n')).toBe(true);
    const depsTail = tileCode.slice(tileCode.lastIndexOf(',['));
    expect(depsTail.includes(tarId), '@mosetta/tar NOT in eager factory deps array').toBe(false);

    // Boot links: @mosetta/tar must NOT be preloaded eagerly, MUST be in the envelope catalog slice
    const page = { id: 'p', reference: ID, children: [] };
    const boot = collectBrowserBoot(page, catalog);
    expect(boot.preloadPaths.some((l) => l.path.includes('@mosetta/tar@')), 'lazy dep NOT preloaded').toBe(false);
    const slice = mosaicTileSlice(page, catalog);
    expect(slice[tarId]?.integrity, 'lazy dep integrity present in envelope catalog slice').toMatch(/^sha256-/);

    // Runtime execution: load tile first (@mosetta/tar must NOT be fetched yet), then invoke loadTar() -> fetched on demand
    const fetchedUrls = [];
    const fetchedIntegrities = new Map();
    const registry = Object.create(null);
    const loader = createModuleLoader({
      base: 'https://cdn.test/',
      integrityOf: (id) => slice[id]?.integrity,
      registry,
      loadScript: async (url, integrity) => {
        fetchedUrls.push(url);
        if (integrity) fetchedIntegrities.set(url, integrity);
        const rel = new URL(url).pathname.replace(/^\//, '');
        const code = built.fs.get(`public/${rel}`);
        if (!code) throw new Error(`missing artifact: ${rel}`);
        const prev = globalThis.__mosetta__;
        globalThis.__mosetta__ = registry;
        try {
          vm.runInThisContext(code, { filename: rel });
        } finally {
          if (prev === undefined) delete globalThis.__mosetta__;
          else globalThis.__mosetta__ = prev;
        }
      },
    });

    const ns = await loader.import(ID);
    expect(fetchedUrls.some((u) => u.includes('@mosetta/tar@')), '@mosetta/tar NOT fetched on initial tile load').toBe(false);
    const kind = await ns.loadTar();
    expect(kind, 'dynamic import("@mosetta/tar") resolved and executed at runtime').toBe('function');
    const tarUrl = fetchedUrls.find((u) => u.includes('@mosetta/tar@'));
    expect(tarUrl, '@mosetta/tar fetched on demand').toBeTruthy();
    expect(fetchedIntegrities.get(tarUrl), 'native SRI passed for lazy dep').toBe(slice[tarId].integrity);
  }, COLD_BUILD_TIMEOUT);

  it('browser script loader sets native script.integrity and crossOrigin="anonymous"', async () => {
    const created = [];
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: () => {
        const listeners = {};
        const el = {
          addEventListener(ev, fn) { listeners[ev] = fn; },
          removeEventListener() {},
          remove() {},
          _fire(ev) { listeners[ev]?.(); },
        };
        created.push(el);
        return el;
      },
      head: {
        appendChild(el) { queueMicrotask(() => el._fire('load')); },
      },
    };
    try {
      const loadScript = createBrowserScriptLoader();
      await loadScript('https://cdn.test/a@1.0.0/a/a.component.js?v=1', 'sha256-abc123');
      expect(created[0].integrity).toBe('sha256-abc123');
      expect(created[0].crossOrigin).toBe('anonymous');
      await loadScript('https://cdn.test/b@1.0.0/b/b.component.js');
      expect(created[1].integrity).toBeUndefined();
      expect(created[1].crossOrigin).toBeUndefined();
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('produces byte-for-byte identical artifacts on native esbuild and esbuild-wasm', async () => {
    const esbuildWasm = await import('esbuild-wasm');
    try {
      await esbuildWasm.initialize({ worker: false });
    } catch {
      // already initialized in this process
    }
    const wasmEngine = {
      transform: (code, opts) => esbuildWasm.transform(code, opts),
      bundle: (opts) => esbuildWasm.build(opts),
    };
    const appRoot = path.join(here, 'fixtures', 'renderapp');
    const [nativeOut, wasmOut] = await Promise.all([
      build(appRoot, { ...nodeBinding, mode: 'production', log: () => {} }),
      build(appRoot, { ...nodeBinding, engine: wasmEngine, mode: 'production', log: () => {} }),
    ]);

    expect(wasmOut.fs.files.size).toBe(nativeOut.fs.files.size);
    const diffs = [];
    for (const [rel, content] of nativeOut.fs.files) {
      const h1 = crypto.createHash('sha256').update(content).digest('hex');
      const h2 = crypto.createHash('sha256').update(wasmOut.fs.get(rel)).digest('hex');
      if (h1 !== h2) diffs.push(rel);
    }
    expect(diffs, `diverged files: ${diffs.join(', ')}`).toEqual([]);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('keeps minified production sourcemap columns exact after dynamic import() rewrites', async () => {
    const srcLines = [
      "import { defineComponentSide } from '@mosetta/react';",
      'export const loadFirst = () => import("@mosetta/tar");',
      'export const loadSecond = () => import("@mosetta/tar");',
      'export const triggerBoom = () => {',
      '  throw new Error("boom-sentinel-after-dynamic-import");',
      '};',
      'export default defineComponentSide({ Component: () => <div>ok</div> });',
    ];
    const built = await buildInMemory({
      'tiles/mapcheck/mapcheck.component.tsx': srcLines.join('\n'),
    }, { brand: 'mapfx', mode: 'production' });

    const js = built.fs.get('public/mapfx@0.0.1/mapcheck/mapcheck.component.js');
    const mapRaw = built.fs.get('private/mapfx@0.0.1/mapcheck/mapcheck.component.js.map');
    expect(mapRaw, 'private sourcemap emitted').toBeTruthy();

    // Locate the sentinel string in the minified JS (line 1, 0-based, right after the banner line 0)
    const jsLines = js.split('\n');
    const sentinel = '"boom-sentinel-after-dynamic-import"';
    const genLine = jsLines.findIndex((l) => l.includes(sentinel));
    expect(genLine, 'minified body is on line 1 (after banner line 0)').toBe(1);
    const genCol = jsLines[genLine].indexOf(sentinel);
    // Sanity check: both __meta.import rewrites occurred earlier on the same line
    expect(jsLines[genLine].indexOf('__meta.import(')).toBeGreaterThan(-1);
    expect(jsLines[genLine].indexOf('__meta.import(')).toBeLessThan(genCol);

    // Decode VLQ mappings on genLine and find the exact mapping at genCol
    const map = JSON.parse(mapRaw);
    const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lookup = new Int8Array(128).fill(-1);
    for (let i = 0; i < VLQ.length; i++) lookup[VLQ.charCodeAt(i)] = i;
    const mapLines = map.mappings.split(';');
    let srcIdx = 0;
    let origLine = 0;
    let origCol = 0;
    let matched = null;
    for (let ln = 0; ln <= genLine; ln++) {
      let col = 0;
      for (const seg of mapLines[ln] ? mapLines[ln].split(',') : []) {
        const nums = [];
        let p = 0;
        while (p < seg.length) {
          let res = 0;
          let sh = 0;
          while (p < seg.length) {
            const d = lookup[seg.charCodeAt(p++)];
            res += (d & 31) << sh;
            sh += 5;
            if ((d & 32) === 0) break;
          }
          nums.push((res & 1) === 1 ? -(res >> 1) : (res >> 1));
        }
        col += nums[0] ?? 0;
        if (nums.length >= 4) {
          srcIdx += nums[1];
          origLine += nums[2];
          origCol += nums[3];
        }
        if (ln === genLine && col <= genCol) {
          matched = { col, srcIdx, origLine, origCol };
        }
      }
    }

    expect(matched, 'sourcemap has a segment for sentinel').toBeTruthy();
    expect(matched.col, 'exact generated column matches after two +7 shifts').toBe(genCol);
    expect(map.sources[matched.srcIdx]).toBe('tiles/mapcheck/mapcheck.component.tsx');
    expect(matched.origLine, 'maps to exact 0-based source line of throw').toBe(4);
    expect(matched.origCol, 'maps to exact 0-based source column of sentinel').toBe(srcLines[4].indexOf(sentinel));
  }, COLD_BUILD_TIMEOUT);
});
