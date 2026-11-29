import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { gzip, writeTar } from '@mosetta/tar';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildSandboxSrcdoc,
  createPortEvaluate,
  ForgeBuildError,
  MutableMemoryFileSystem,
  packageCacheKey,
  PackageStore,
  PaletteTypeChecker,
  verifyIntegrity,
} from '../src/browser-forge';
import type { ICacheLike } from '../src/browser-forge';

class MemoryCache implements ICacheLike {
  readonly store = new Map<string, Uint8Array>();

  match(request: string | Request): Promise<Response | undefined> {
    const key = typeof request === 'string' ? request : request.url;
    const data = this.store.get(key);
    return Promise.resolve(data ? new Response(new Uint8Array(data)) : undefined);
  }

  async put(request: string | Request, response: Response): Promise<void> {
    const key = typeof request === 'string' ? request : request.url;
    this.store.set(key, new Uint8Array(await response.arrayBuffer()));
  }

  delete(request: string | Request): Promise<boolean> {
    const key = typeof request === 'string' ? request : request.url;
    return Promise.resolve(this.store.delete(key));
  }

  keys(): Promise<readonly Request[]> {
    return Promise.resolve([...this.store.keys()].map((k) => new Request(k)));
  }
}

async function makeTgz(files: Record<string, string>, alg: 'sha256' | 'sha512' = 'sha512'): Promise<{ bytes: Uint8Array; integrity: string }> {
  const enc = new TextEncoder();
  const tar = writeTar(Object.entries(files).map(([name, text]) => ({ name: `package/${name}`, data: enc.encode(text) })));
  const bytes = await gzip(tar);
  const integrity = `${alg}-${nodeCrypto.createHash(alg).update(bytes).digest('base64')}`;
  return { bytes, integrity };
}

describe('@mosetta/browser-forge: PackageStore', () => {
  it('hydrates from mega-bundle + network, verifies sha256/sha512, mirrors @types, and recovers corrupt LRU index', async () => {
    const pkgA = await makeTgz({ 'package.json': '{"name":"pkg-a","version":"1.0.0"}', 'index.js': 'export const a = 1;' }, 'sha256');
    const pkgB = await makeTgz({ 'package.json': '{"name":"pkg-b","version":"1.0.0"}', 'index.js': 'export const b = 2;' }, 'sha512');
    const typesPkg = await makeTgz({ 'package.json': '{"name":"@types/demo","version":"1.0.0"}', 'index.d.ts': 'export declare const x: number;' });
    const megaBundle = writeTar([{ name: 'pkg-a@1.0.0.tgz', data: pkgA.bytes }]);

    await verifyIntegrity(pkgA.bytes, pkgA.integrity, 'pkg-a@1.0.0');
    await verifyIntegrity(pkgA.bytes, null, 'pkg-a@1.0.0');

    const cache = new MemoryCache();
    cache.store.set('https://mosetta-forge.cache/__lru_index__.json', new TextEncoder().encode('{corrupt'));

    const store = new PackageStore({
      cache,
      frameworkBundleUrl: 'https://forge.test/framework.tar',
      tarballUrl: (name, ver) => `https://forge.test/npm/${encodeURIComponent(name)}/${ver}.tgz`,
      maxEntries: 2,
      fetchImpl: (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://forge.test/framework.tar') return Promise.resolve(new Response(new Uint8Array(megaBundle)));
        if (url.includes('pkg-b')) return Promise.resolve(new Response(new Uint8Array(pkgB.bytes)));
        if (url.includes('demo')) return Promise.resolve(new Response(new Uint8Array(typesPkg.bytes)));
        return Promise.resolve(new Response(null, { status: 404 }));
      },
    });

    const mfs = new MutableMemoryFileSystem();
    const entries = [
      { name: 'pkg-a', version: '1.0.0', depPath: 'pkg-a@1.0.0', integrity: pkgA.integrity, dirRel: 'node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a' },
      { name: 'pkg-b', version: '1.0.0', depPath: 'pkg-b@1.0.0', integrity: pkgB.integrity, dirRel: 'node_modules/.pnpm/pkg-b@1.0.0/node_modules/pkg-b' },
      { name: '@types/demo', version: '1.0.0', depPath: '@types/demo@1.0.0', integrity: typesPkg.integrity, dirRel: 'node_modules/.pnpm/@types+demo@1.0.0/node_modules/@types/demo' },
    ];

    const first = await store.hydratePackages(mfs, '/palette', entries);
    expect(first.fromBundle).toBe(1);
    expect(first.fromNetwork).toBe(2);
    expect(mfs.readText('/palette/node_modules/@types/demo/index.d.ts')).toBe('export declare const x: number;');
    expect(cache.store.size).toBeLessThanOrEqual(3);
    expect(packageCacheKey('@types/demo', '1.0.0')).toContain('%40types%2Fdemo@1.0.0.tgz');

    // Second hydration hits already-populated virtual FS without fetching again
    const second = await store.hydratePackages(mfs, '/palette', entries);
    expect(second.fromCache).toBe(3);
    expect(second.fromNetwork).toBe(0);
    expect(second.unpackedFiles).toBe(0);
  });
});

describe('@mosetta/browser-forge: PaletteTypeChecker & sandboxEvaluate', () => {
  it('resolves exports.types and sibling .d.ts incrementally', () => {
    const req = createRequire(import.meta.url);
    const tsLibDir = nodePath.dirname(req.resolve('typescript'));
    const mfs = new MutableMemoryFileSystem();
    for (const file of fs.readdirSync(tsLibDir)) {
      if (file.startsWith('lib.es') && file.endsWith('.d.ts')) {
        mfs.set(`/ts-lib/${file}`, fs.readFileSync(nodePath.join(tsLibDir, file)));
      }
    }

    mfs.writeText('/palette/node_modules/.pnpm/sibling@1.0.0/node_modules/sibling/package.json', '{"name":"sibling"}');
    mfs.writeText('/palette/node_modules/.pnpm/sibling@1.0.0/node_modules/sibling/index.js', 'export const n = 1;');
    mfs.writeText('/palette/node_modules/.pnpm/sibling@1.0.0/node_modules/sibling/index.d.ts', 'export declare const n: number;');

    const tileFile = '/palette/tiles/demo/demo.ts';
    mfs.writeText(tileFile, 'import { n } from "sibling";\nexport const doubled: number = n * 2;\n');

    const checker = new PaletteTypeChecker({
      ts,
      fs: mfs,
      root: '/palette',
      libDir: '/ts-lib',
      typesDir: '/palette/node_modules/@types',
      resolver: {
        resolve: (spec) => (spec === 'sibling' ? '/palette/node_modules/.pnpm/sibling@1.0.0/node_modules/sibling/index.js' : null),
      },
    });

    expect(checker.check().ok).toBe(true);
    mfs.writeText(tileFile, 'import { n } from "sibling";\nexport const doubled: string = n;\n');
    const broken = checker.check([tileFile]);
    expect(broken.ok).toBe(false);
    expect(checker.formatText(broken.diagnostics)).toContain('tiles/demo/demo.ts(2,14): error TS2322');
    checker.dispose();
  });

  it('rejects with retryable ForgeBuildError when sandbox port times out', async () => {
    expect(buildSandboxSrcdoc()).toContain('mosetta-sandbox-ready');
    const { port1, port2 } = new MessageChannel();
    const evaluate = createPortEvaluate(port1, 25);
    await expect(evaluate('export const x = 1;')).rejects.toSatisfy((err: unknown) => err instanceof ForgeBuildError
      && err.retryable === true);
    port1.close();
    port2.close();
  });
});
