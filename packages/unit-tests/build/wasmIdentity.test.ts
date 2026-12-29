import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { frameworkFileOf, frameworkResolutions } from '@mosetta/build/node';
import { ISOLATE_ENTRY_MODULE } from '../../router/src/core/verdictTypes';
import type { IArtifactRef, ILineInstruction } from '../../router/src/core/verdictTypes';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { packageDirOf, PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { NativeWorkerLoader } from '../../runtime-host/src/platform/real/nativeLoader';
import type { INativeLoaderEvalOptions, INativeLoaderBinding } from '../../runtime-host/src/platform/real/nativeTypes';
import { ArtifactStore } from '../../server/src/factory/artifactStore';
import {
  buildIsolateName,
  buildWorkerCode,
  computeRuntimeIdentity,
  computeWorkerCodeHash,
} from '../../server/src/factory/recomposeCodec';
import type { ILocated, StoreResolver } from '../../server/src/factory/shared';

const nodeFS = new NodeFileSystem();
const repoRoot = path.resolve(import.meta.dirname, '../../..');
const frameworkDir = packageDirOf(nodeFS, frameworkFileOf('@mosetta/build')) ?? repoRoot;
const enginePromise = createEsbuildEngine();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a valid minimal WebAssembly binary with a 1-byte version tag in a custom section. */
function makeMinimalWasm(tagByte: number): Uint8Array {
  // Magic (\0asm) + version (1) + custom section id(0) size(3) nameLen(1) 'v'(0x76) tagByte
  const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x76, tagByte]);
  if (!WebAssembly.validate(bytes)) {
    throw new Error(`Generated Wasm fixture with tag ${tagByte} is invalid`);
  }
  return bytes;
}

/** Build a minimal deterministic binary PNG-like payload differing only in `tagByte`. */
function makeMinimalPng(tagByte: number): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, tagByte]);
}

function sha256Hex(bytes: Uint8Array | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function asUint8(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  throw new Error(`Expected string or Uint8Array artifact, got ${typeof value}`);
}

interface IFixtureOptions {
  readonly subdir?: string;
  readonly wasmBytes: Uint8Array;
  readonly pngBytes: Uint8Array;
  readonly extraServerTile?: { readonly name: string; readonly wasmBytes: Uint8Array };
}

function createFixtureRoot(options: IFixtureOptions): { readonly dir: string; readonly resolver: PackagesResolver } {
  const baseTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-wasm-identity-'));
  tempDirs.push(baseTemp);
  const dir = options.subdir ? path.join(baseTemp, options.subdir) : baseTemp;
  fs.mkdirSync(dir, { recursive: true });

  const files: Record<string, string | Uint8Array> = {
    'package.json': JSON.stringify({
      name: 'wasm-demo',
      version: '1.0.0',
      type: 'module',
      mosetta: { title: 'Wasm Demo' },
      exports: {
        './*': './tiles/*/*.component.tsx',
        './*/server': './tiles/*/*.server.ts',
      },
      dependencies: {
        react: '19.2.0',
        'react-dom': '19.2.0',
        '@mosetta/react': '0.0.60',
      },
    }, null, 2),
    'package-lock.json': JSON.stringify({
      name: 'wasm-demo',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'wasm-demo', version: '1.0.0' } },
    }, null, 2),
    'tiles/calc/badge.png': options.pngBytes,
    'tiles/calc/calc.icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>\n',
    'tiles/calc/calc.component.tsx': [
      'import { defineComponentSide } from \'@mosetta/react\';',
      'import badgeUrl from \'./badge.png\';',
      'export default defineComponentSide({',
      '  Component() { return badgeUrl as unknown as null; },',
      '  defaultSettings() { return { badgeUrl }; },',
      '});',
      '',
    ].join('\n'),
    'tiles/calc/calc.wasm': options.wasmBytes,
    'tiles/calc/calc.server.ts': [
      'import calcWasm from \'./calc.wasm\';',
      'export default {',
      '  async fetch(): Promise<Response> {',
      '    return Response.json({ hasWasm: Boolean(calcWasm) });',
      '  },',
      '};',
      '',
    ].join('\n'),
  };

  if (options.extraServerTile) {
    const { name, wasmBytes } = options.extraServerTile;
    files[`tiles/${name}/${name}.component.tsx`] = [
      'import { defineComponentSide } from \'@mosetta/react\';',
      'export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });',
      '',
    ].join('\n');
    files[`tiles/${name}/calc.wasm`] = wasmBytes;
    files[`tiles/${name}/${name}.server.ts`] = [
      'import calcWasm from \'./calc.wasm\';',
      'export default {',
      '  async fetch(): Promise<Response> {',
      '    return Response.json({ sibling: true, hasWasm: Boolean(calcWasm) });',
      '  },',
      '};',
      '',
    ].join('\n');
  }

  fs.symlinkSync(path.resolve(repoRoot, 'node_modules'), path.join(dir, 'node_modules'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }

  const catalog = {
    ...scanCatalog({ fileSystem: nodeFS, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
    framework: frameworkResolutions(),
  };
  const resolver = new PackagesResolver({ fileSystem: nodeFS, catalog });
  return { dir, resolver };
}

function createSnapshotStoreResolver(
  outputFs: { get(key: string): Uint8Array | string | undefined },
  overrides: Readonly<Record<string, Uint8Array | string | null>> = {},
): StoreResolver {
  const resolverLike = {
    locate(ref: IArtifactRef): ILocated | null {
      const prefix = ref.store === 'provider-private' ? 'private/' : ref.store === 'provider-public' ? 'public/' : '';
      if (!prefix) return null;
      const fullKey = `${prefix}${ref.path}`;
      return {
        asset: {
          providerKey: ref.provider ?? 'primary',
          sourceUrl: `https://store.local/${fullKey}`,
          store: ref.store === 'provider-private' ? 'private-code' : 'public-code',
          key: ref.path,
        },
        url: `https://store.local/${fullKey}`,
        ...(ref.integrity ? { integrity: ref.integrity } : {}),
        read(): Promise<Response> {
          const data = Object.hasOwn(overrides, fullKey) ? overrides[fullKey] : outputFs.get(fullKey);
          return Promise.resolve(data === undefined || data === null
            ? new Response('Not Found', { status: 404 })
            : new Response(asUint8(data).slice().buffer));
        },
      };
    },
  };
  return resolverLike as unknown as StoreResolver;
}

const CALC_SERVER_ID = 'wasm-demo@1.0.0/calc/server';
const CALC_COMPONENT_ID = 'wasm-demo@1.0.0/calc/component';
const SIBLING_SERVER_ID = 'wasm-demo@1.0.0/sibling/server';
const CALC_SERVER_JS = artifactKeyOf(CALC_SERVER_ID)!;
const CALC_SERVER_JSON = artifactKeyOf(CALC_SERVER_ID, 'json')!;
const CALC_SERVER_MAP_NAME = `${path.posix.basename(CALC_SERVER_JS)}.map`;
const CALC_COMPONENT_JS = artifactKeyOf(CALC_COMPONENT_ID, 'js')!;
const CALC_COMPONENT_JSON = artifactKeyOf(CALC_COMPONENT_ID, 'json')!;
const SIBLING_SERVER_JS = artifactKeyOf(SIBLING_SERVER_ID)!;
const SIBLING_SERVER_JSON = artifactKeyOf(SIBLING_SERVER_ID, 'json')!;

async function materializeToRuntimeIdentity(
  outputFs: { get(key: string): Uint8Array | string | undefined },
  overrides: Readonly<Record<string, Uint8Array | string | null>> = {},
) {
  const descriptorRaw = outputFs.get(`private/${CALC_SERVER_JSON}`);
  expect(descriptorRaw).toBeDefined();
  const descriptor = JSON.parse(Buffer.from(asUint8(descriptorRaw)).toString('utf8')) as {
    id: string;
    integrity: string;
    assets: string[];
  };

  const iso: ILineInstruction = {
    cacheId: `sa:${CALC_SERVER_ID}`,
    modules: {
      [ISOLATE_ENTRY_MODULE]: {
        store: 'provider-private',
        path: CALC_SERVER_JS,
        integrity: descriptor.integrity,
      },
    },
  };

  const artifactStore = new ArtifactStore('proj-1', null);
  const storeResolver = createSnapshotStoreResolver(outputFs, overrides);
  const composed = await artifactStore.compose(iso, storeResolver, 'epoch-1');
  if (composed instanceof Response) {
    return { response: composed, descriptor };
  }

  const workerCode = buildWorkerCode(iso, composed, null);
  const runtimeId = await computeRuntimeIdentity();
  const codeHash = await computeWorkerCodeHash(workerCode, runtimeId);
  const isolateName = await buildIsolateName({
    scope: 'proj-1',
    iso,
    workerCode,
    runtimeId,
  });

  const captured: INativeLoaderEvalOptions[] = [];
  const binding: INativeLoaderBinding = {
    supportsContextPolicy: true,
    eval(req: INativeLoaderEvalOptions): Promise<Response> {
      captured.push(req);
      return Promise.resolve(new Response('ok', { status: 200 }));
    },
  };
  const nativeLoader = new NativeWorkerLoader(binding);
  const res = await nativeLoader.get(isolateName, () => workerCode).getEntrypoint().fetch(new Request('https://demo.local/run'));
  expect(res.status).toBe(200);
  expect(captured).toHaveLength(1);

  return {
    response: null,
    descriptor,
    composed,
    materializedAssets: artifactStore.assetsOf(composed),
    codeHash,
    isolateName,
    nativeRequest: captured[0],
  };
}

describe('PM-0176 Wasm, binary asset, and private server module identity from build to runtime hash', () => {
  it('orders binary references independently of import order without moving private maps', async () => {
    const fixture = createFixtureRoot({ wasmBytes: makeMinimalWasm(1), pngBytes: makeMinimalPng(1) });
    const tile = path.join(fixture.dir, 'tiles/calc');
    for (const name of ['zeta', 'alpha', 'beta']) {
      fs.writeFileSync(path.join(tile, name + '.wasm'), makeMinimalWasm(name.length));
      fs.writeFileSync(path.join(tile, name + '.png'), makeMinimalPng(name.length));
    }
    for (const [entry, ext] of [['calc.component.tsx', 'png'], ['calc.server.ts', 'wasm']]) {
      const file = path.join(tile, entry);
      const imports = ['zeta', 'alpha', 'beta'].map((name) => `import './${name}.${ext}';`);
      fs.writeFileSync(file, [...imports, fs.readFileSync(file, 'utf8')].join('\n'));
    }
    const snapshot = await build(fixture.dir, {
      mode: 'production', fileSystem: nodeFS, resolver: fixture.resolver,
      engine: await enginePromise, frameworkDir, log: () => undefined,
    });
    const assets = (key: string): string[] => {
      const text = Buffer.from(asUint8(snapshot.fs.get(key))).toString('utf8');
      return (JSON.parse(text) as { assets: string[] }).assets;
    };
    expect(assets(`private/${CALC_SERVER_JSON}`)).toEqual([
      'alpha.wasm', 'beta.wasm', 'calc.wasm', 'zeta.wasm', 'calc.server.mjs.map',
    ]);
    expect(assets(`public/${CALC_COMPONENT_JSON}`).map((file) => file.split('_')[0]))
      .toEqual(['alpha', 'badge', 'beta', 'zeta']);
  });

  it('produces identical build bytes and runtime hashes across different build directories and path depths', async () => {
    const wasmV1 = makeMinimalWasm(0x01);
    const pngV1 = makeMinimalPng(0x11);
    const engine = await enginePromise;

    const fixtureA = createFixtureRoot({ wasmBytes: wasmV1, pngBytes: pngV1 });
    const fixtureB = createFixtureRoot({ subdir: 'nested/deep/checkout', wasmBytes: wasmV1, pngBytes: pngV1 });

    const buildA = await build(fixtureA.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixtureA.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });
    const buildB = await build(fixtureB.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixtureB.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });

    // 1. Private server monolith + Wasm sidecar + descriptors are byte-identical across directories.
    const serverJsA = asUint8(buildA.fs.get(`private/${CALC_SERVER_JS}`));
    const serverJsB = asUint8(buildB.fs.get(`private/${CALC_SERVER_JS}`));
    expect(Buffer.compare(serverJsA, serverJsB)).toBe(0);
    const serverJsText = Buffer.from(serverJsA).toString('utf8');
    expect(serverJsText).not.toContain('sourceMappingURL');
    expect(serverJsText).not.toContain(fixtureA.dir);
    expect(serverJsText).not.toContain(fixtureB.dir);

    const wasmOutA = asUint8(buildA.fs.get('private/wasm-demo@1.0.0/calc/calc.wasm'));
    const wasmOutB = asUint8(buildB.fs.get('private/wasm-demo@1.0.0/calc/calc.wasm'));
    expect(Buffer.compare(wasmOutA, wasmV1)).toBe(0);
    expect(Buffer.compare(wasmOutA, wasmOutB)).toBe(0);

    for (const key of [
      `private/${CALC_SERVER_JSON}`,
      'private/wasm-demo@1.0.0/manifest.json',
      'private/index.json',
      `public/${CALC_COMPONENT_JS}`,
      `public/${CALC_COMPONENT_JSON}`,
      'public/wasm-demo@1.0.0/manifest.json',
    ]) {
      expect(Buffer.compare(asUint8(buildA.fs.get(key)), asUint8(buildB.fs.get(key))), `artifact ${key} diverged`).toBe(0);
    }

    // 2. Public binary assets (PNG + SVG icon) have identical hashed filenames and bytes across directories.
    const compDescA = JSON.parse(Buffer.from(asUint8(buildA.fs.get(`public/${CALC_COMPONENT_JSON}`))).toString('utf8')) as {
      assets: string[];
      icon?: string;
    };
    const badgeAsset = compDescA.assets.find((name) => name.startsWith('badge_') && name.endsWith('.png'));
    expect(badgeAsset).toBeDefined();
    expect(compDescA.icon).toMatch(/^component\.icon\.[0-9a-f]{10}\.svg$/);
    expect(Buffer.compare(
      asUint8(buildA.fs.get(`public/wasm-demo@1.0.0/calc/${badgeAsset}`)),
      asUint8(buildB.fs.get(`public/wasm-demo@1.0.0/calc/${badgeAsset}`)),
    )).toBe(0);
    expect(Buffer.compare(asUint8(buildA.fs.get(`public/wasm-demo@1.0.0/calc/${badgeAsset}`)), pngV1)).toBe(0);
    expect(Buffer.compare(
      asUint8(buildA.fs.get(`public/wasm-demo@1.0.0/calc/${compDescA.icon}`)),
      asUint8(buildB.fs.get(`public/wasm-demo@1.0.0/calc/${compDescA.icon}`)),
    )).toBe(0);

    // 3. Full runtime composition -> WorkerCode hash -> Isolate name -> NativeWorkerLoader payload is identical.
    const rtA = await materializeToRuntimeIdentity(buildA.fs);
    const rtB = await materializeToRuntimeIdentity(buildB.fs);
    expect(rtA.response).toBeNull();
    expect(rtB.response).toBeNull();
    expect(rtA.codeHash).toBe(rtB.codeHash);
    expect(rtA.isolateName).toBe(rtB.isolateName);
    expect(rtA.materializedAssets).toEqual(rtB.materializedAssets);
    expect(rtA.nativeRequest?.modules).toEqual(rtB.nativeRequest?.modules);
  });

  it('changes runtime hashes when Wasm bytes change by 1 byte and updates hashed binary asset refs when PNG changes', async () => {
    const engine = await enginePromise;
    const wasmV1 = makeMinimalWasm(0x01);
    const wasmV2 = makeMinimalWasm(0x02);
    const pngV1 = makeMinimalPng(0x11);
    const pngV2 = makeMinimalPng(0x22);

    const fixtureV1 = createFixtureRoot({ wasmBytes: wasmV1, pngBytes: pngV1 });
    const fixtureWasmMut = createFixtureRoot({ wasmBytes: wasmV2, pngBytes: pngV1 });
    const fixturePngMut = createFixtureRoot({ wasmBytes: wasmV1, pngBytes: pngV2 });

    const buildV1 = await build(fixtureV1.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixtureV1.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });
    const buildWasmMut = await build(fixtureWasmMut.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixtureWasmMut.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });
    const buildPngMut = await build(fixturePngMut.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixturePngMut.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });

    // Wasm 1-byte mutation: emitted Wasm bytes differ while JS bytes stay identical, and runtime hashes MUST diverge.
    expect(Buffer.compare(
      asUint8(buildV1.fs.get('private/wasm-demo@1.0.0/calc/calc.wasm')),
      asUint8(buildWasmMut.fs.get('private/wasm-demo@1.0.0/calc/calc.wasm')),
    )).not.toBe(0);
    expect(Buffer.compare(
      asUint8(buildV1.fs.get(`private/${CALC_SERVER_JS}`)),
      asUint8(buildWasmMut.fs.get(`private/${CALC_SERVER_JS}`)),
    )).toBe(0);

    const rtV1 = await materializeToRuntimeIdentity(buildV1.fs);
    const rtWasmMut = await materializeToRuntimeIdentity(buildWasmMut.fs);
    expect(rtV1.response).toBeNull();
    expect(rtWasmMut.response).toBeNull();
    expect(rtV1.codeHash).not.toBe(rtWasmMut.codeHash);
    expect(rtV1.isolateName).not.toBe(rtWasmMut.isolateName);
    expect(rtV1.nativeRequest?.modules?.['calc.wasm']).not.toEqual(rtWasmMut.nativeRequest?.modules?.['calc.wasm']);

    const wasmPinV1 = rtV1.materializedAssets?.find((a) => a.key.endsWith('/calc.wasm'));
    const wasmPinV2 = rtWasmMut.materializedAssets?.find((a) => a.key.endsWith('/calc.wasm'));
    expect(wasmPinV1?.integrity).toMatch(/^sha256-/);
    expect(wasmPinV2?.integrity).toMatch(/^sha256-/);
    expect(wasmPinV1?.integrity).not.toBe(wasmPinV2?.integrity);

    // Binary PNG 1-byte mutation: content-hashed filename, emitted bytes, JS reference, and descriptor SRI all change.
    const compV1 = JSON.parse(Buffer.from(asUint8(buildV1.fs.get(`public/${CALC_COMPONENT_JSON}`))).toString('utf8')) as {
      assets: string[];
      integrity: string;
    };
    const compPngMut = JSON.parse(Buffer.from(asUint8(buildPngMut.fs.get(`public/${CALC_COMPONENT_JSON}`))).toString('utf8')) as {
      assets: string[];
      integrity: string;
    };
    const badgeV1 = compV1.assets.find((a) => a.startsWith('badge_') && a.endsWith('.png'));
    const badgeV2 = compPngMut.assets.find((a) => a.startsWith('badge_') && a.endsWith('.png'));
    expect(badgeV1).toBeDefined();
    expect(badgeV2).toBeDefined();
    expect(badgeV1).not.toBe(badgeV2);
    expect(compV1.integrity).not.toBe(compPngMut.integrity);
    expect(sha256Hex(asUint8(buildPngMut.fs.get(`public/wasm-demo@1.0.0/calc/${badgeV2}`)))).toBe(sha256Hex(pngV2));
  });

  it('verifies all emitted references and fails closed on missing Wasm, tampered JS SRI, or conflicting bundle Wasm', async () => {
    const engine = await enginePromise;
    const wasmV1 = makeMinimalWasm(0x01);
    const wasmV2 = makeMinimalWasm(0x02);
    const pngV1 = makeMinimalPng(0x11);

    const fixture = createFixtureRoot({
      wasmBytes: wasmV1,
      pngBytes: pngV1,
      extraServerTile: { name: 'sibling', wasmBytes: wasmV2 },
    });
    const built = await build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine,
      frameworkDir,
      log: () => undefined,
    });

    // Reference check: every declared private & public asset exists in build output and matches code imports.
    const serverJs = Buffer.from(asUint8(built.fs.get(`private/${CALC_SERVER_JS}`))).toString('utf8');
    expect(serverJs).toContain('./calc.wasm');
    const serverDesc = JSON.parse(Buffer.from(asUint8(built.fs.get(`private/${CALC_SERVER_JSON}`))).toString('utf8')) as {
      assets: string[];
      integrity: string;
    };
    expect(serverDesc.assets).toContain('calc.wasm');
    expect(serverDesc.assets).toContain(CALC_SERVER_MAP_NAME);
    for (const asset of serverDesc.assets) {
      expect(built.fs.get(`private/wasm-demo@1.0.0/calc/${asset}`), `missing private asset ${asset}`).toBeDefined();
    }

    const compJs = Buffer.from(asUint8(built.fs.get(`public/${CALC_COMPONENT_JS}`))).toString('utf8');
    const compDesc = JSON.parse(Buffer.from(asUint8(built.fs.get(`public/${CALC_COMPONENT_JSON}`))).toString('utf8')) as {
      assets: string[];
      icon?: string;
    };
    for (const asset of compDesc.assets) {
      expect(built.fs.get(`public/wasm-demo@1.0.0/calc/${asset}`), `missing public asset ${asset}`).toBeDefined();
    }
    const badgeName = compDesc.assets.find((a) => a.startsWith('badge_') && a.endsWith('.png'));
    expect(badgeName).toBeDefined();
    expect(compJs).toContain(`./${badgeName}`);
    expect(compDesc.icon && built.fs.get(`public/wasm-demo@1.0.0/calc/${compDesc.icon}`)).toBeDefined();

    // Fail-closed 1: missing declared Wasm asset -> 404 ARTIFACT_NOT_FOUND
    const missingWasm = await materializeToRuntimeIdentity(built.fs, {
      'private/wasm-demo@1.0.0/calc/calc.wasm': null,
    });
    expect(missingWasm.response?.status).toBe(404);
    expect(await missingWasm.response?.json()).toMatchObject({ error: { code: 'ARTIFACT_NOT_FOUND' } });

    // Fail-closed 2: tampered private server JS bytes -> 502 INTEGRITY_MISMATCH
    const tamperedJs = await materializeToRuntimeIdentity(built.fs, {
      [`private/${CALC_SERVER_JS}`]: `${serverJs}\n// tampered`,
    });
    expect(tamperedJs.response?.status).toBe(502);
    expect(await tamperedJs.response?.json()).toMatchObject({ error: { code: 'INTEGRITY_MISMATCH' } });

    // Fail-closed 3: conflicting co-located Wasm bytes under the same name in one palette action bundle -> 409 BUNDLE_ASSET_CONFLICT
    const siblingDesc = JSON.parse(Buffer.from(asUint8(built.fs.get(`private/${SIBLING_SERVER_JSON}`))).toString('utf8')) as {
      integrity: string;
    };
    const bundleStore = new ArtifactStore('proj-1', null);
    const bundleRes = await bundleStore.composeActionBundle(
      {
        release: 'wasm-demo@1.0.0',
        targetId: CALC_SERVER_ID,
        trustedSystem: false,
        tiles: {
          [CALC_SERVER_ID]: {
            store: 'provider-private',
            path: CALC_SERVER_JS,
            integrity: serverDesc.integrity,
          },
          [SIBLING_SERVER_ID]: {
            store: 'provider-private',
            path: SIBLING_SERVER_JS,
            integrity: siblingDesc.integrity,
          },
        },
      },
      createSnapshotStoreResolver(built.fs),
      'epoch-1',
    );
    // Target succeeds, conflicting sibling is rejected with 409 and excluded from the admitted bundle.
    expect(bundleRes).not.toBeInstanceOf(Response);
    if (!(bundleRes instanceof Response)) {
      expect(bundleRes.admittedTargets.has(CALC_SERVER_ID)).toBe(true);
      expect(bundleRes.admittedTargets.has(SIBLING_SERVER_ID)).toBe(false);
    }
  });
});
