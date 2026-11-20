import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { gzip, writeTar } from '../../tar/src/tar.mjs';
import { loadLockEdges } from '../../build/src/scanner.mjs';
import {
  buildSandboxSrcdoc,
  createPortEvaluate,
  crypto as browserCrypto,
  lockMatchesPackageJson,
  MutableMemoryFileSystem,
  PackageStore,
  PaletteTypeChecker,
  parseLockPackages,
  path as browserPath,
  resolvePnpmLockV9,
  verifyIntegrity,
} from '../../browser-forge/src/browser-forge';
import type { ICacheLike, INpmAbbreviatedMetadata } from '../../browser-forge/src/browser-forge';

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

async function makeTgz(files: Record<string, string>): Promise<{ bytes: Uint8Array; integrity: string }> {
  const enc = new TextEncoder();
  const tar = writeTar(Object.entries(files).map(([name, text]) => ({ name: `package/${name}`, data: enc.encode(text) })));
  const bytes = await gzip(tar);
  const integrity = `sha512-${nodeCrypto.createHash('sha512').update(bytes).digest('base64')}`;
  return { bytes, integrity };
}

describe('@mosetta/browser-forge: nodeApiBrowser', () => {
  it('matches node:crypto for sha1 and sha256 in hex and base64', () => {
    for (const sample of ['', 'mosetta', 'tile forge 🚀', 'x'.repeat(12000)]) {
      for (const alg of ['sha1', 'sha256'] as const) {
        for (const enc of ['hex', 'base64'] as const) {
          expect(browserCrypto.createHash(alg).update(sample).digest(enc))
            .toBe(nodeCrypto.createHash(alg).update(sample).digest(enc));
        }
      }
    }
    expect(browserCrypto.getHashes()).toContain('sha256');
  });

  it('implements POSIX path operations accurately', () => {
    expect(browserPath.join('/a/b', '../c', 'd.ts')).toBe('/a/c/d.ts');
    expect(browserPath.relative('/repo/packages/a', '/repo/packages/b/x.ts')).toBe('../b/x.ts');
    expect(browserPath.dirname('/repo/tiles/btn/btn.tsx')).toBe('/repo/tiles/btn');
    expect(browserPath.basename('/repo/tiles/btn/btn.tsx', '.tsx')).toBe('btn');
    expect(browserPath.extname('/repo/tiles/btn/btn.tsx')).toBe('.tsx');
  });
});

describe('@mosetta/browser-forge: MutableMemoryFileSystem', () => {
  it('tracks monotonic mtimes across writes and syncPrefix diffs cleanly', () => {
    const mfs = new MutableMemoryFileSystem();
    const v1 = mfs.writeText('/palette/tiles/a/a.tsx', 'export const a = 1;');
    const v2 = mfs.writeText('/palette/tiles/a/a.tsx', 'export const a = 2;');
    expect(v2).toBeGreaterThan(v1);
    expect(mfs.mtimeMs('/palette/tiles/a/a.tsx')).toBe(v2);
    expect(mfs.isDirectory('/palette/tiles/a/')).toBe(true);

    // node_modules survives syncPrefix while removed source files are deleted
    mfs.writeText('/palette/node_modules/pkg/index.js', 'module.exports = 1;');
    const diff = mfs.syncPrefix('/palette', {
      'tiles/a/a.tsx': 'export const a = 2;',
      'tiles/b/b.tsx': 'export const b = 3;',
    });
    expect(diff.added).toEqual(['/palette/tiles/b/b.tsx']);
    expect(diff.updated).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(mfs.exists('/palette/node_modules/pkg/index.js')).toBe(true);
  });
});

describe('@mosetta/browser-forge: lockResolver', () => {
  const registry: Record<string, INpmAbbreviatedMetadata> = {
    clsx: {
      name: 'clsx',
      'dist-tags': { latest: '2.1.1' },
      versions: {
        '2.1.0': { version: '2.1.0', dist: { integrity: 'sha512-clsx210' } },
        '2.1.1': { version: '2.1.1', dist: { integrity: 'sha512-clsx211' } },
      },
    },
    'my-helper': {
      name: 'my-helper',
      'dist-tags': { latest: '1.2.0' },
      versions: {
        '1.2.0': {
          version: '1.2.0',
          dependencies: { clsx: '^2.1.0' },
          dist: { integrity: 'sha512-helper120' },
        },
      },
    },
    'peer-picky': {
      name: 'peer-picky',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          version: '1.0.0',
          peerDependencies: { clsx: '^1.0.0' },
          dist: { integrity: 'sha512-picky100' },
        },
      },
    },
  };

  it('produces valid pnpm-lock.yaml v9 readable by @mosetta/build/scanner', async () => {
    const pkgJson = JSON.stringify({
      name: 'demo',
      version: '0.0.1',
      dependencies: { 'my-helper': '^1.0.0' },
      devDependencies: { clsx: '^2.1.0' },
    });
    const res = await resolvePnpmLockV9({
      packageJson: pkgJson,
      fetchMetadata: (name) => Promise.resolve(registry[name] ?? null),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(lockMatchesPackageJson(pkgJson, res.lockYaml)).toBe(true);
    expect(lockMatchesPackageJson(JSON.stringify({ dependencies: { clsx: '^2.0.0' } }), res.lockYaml)).toBe(false);

    const parsed = parseLockPackages(res.lockYaml);
    expect(parsed.map((p) => `${p.name}@${p.version}`).sort()).toEqual(['clsx@2.1.1', 'my-helper@1.2.0']);

    // Verify @mosetta/build/scanner parses the generated lockfile with exact edges
    const mfs = new MutableMemoryFileSystem();
    mfs.writeText('/palette/package.json', pkgJson);
    mfs.writeText('/palette/pnpm-lock.yaml', res.lockYaml);
    const { edges } = loadLockEdges(mfs, '/palette') as unknown as { edges: Record<string, Record<string, string>> };
    expect(edges['/palette']?.['my-helper']).toBe('/palette/node_modules/.pnpm/my-helper@1.2.0/node_modules/my-helper');
    expect(edges['/palette/node_modules/.pnpm/my-helper@1.2.0/node_modules/my-helper']?.clsx)
      .toBe('/palette/node_modules/.pnpm/clsx@2.1.1/node_modules/clsx');
  });

  it('returns fallback: true on exotic specifiers, overrides, or conflicting peer ranges', async () => {
    const gitRes = await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { foo: 'git+https://github.com/a/b.git' } }),
      fetchMetadata: () => Promise.resolve(null),
    });
    expect(gitRes).toMatchObject({ ok: false, fallback: true });

    const overrideRes = await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { clsx: '^2.1.0' }, overrides: { clsx: '2.1.0' } }),
      fetchMetadata: (name) => Promise.resolve(registry[name] ?? null),
    });
    expect(overrideRes).toMatchObject({ ok: false, fallback: true });

    const peerConflict = await resolvePnpmLockV9({
      packageJson: JSON.stringify({ dependencies: { clsx: '^2.1.0', 'peer-picky': '^1.0.0' } }),
      fetchMetadata: (name) => Promise.resolve(registry[name] ?? null),
    });
    expect(peerConflict).toMatchObject({ ok: false, fallback: true });
  });
});

describe('@mosetta/browser-forge: PackageStore', () => {
  it('hydrates from mega-bundle + network, verifies integrity, and enforces LRU eviction', async () => {
    const pkgA = await makeTgz({ 'package.json': '{"name":"pkg-a","version":"1.0.0"}', 'index.js': 'export const a = 1;' });
    const pkgB = await makeTgz({ 'package.json': '{"name":"pkg-b","version":"1.0.0"}', 'index.js': 'export const b = 2;' });
    const typesPkg = await makeTgz({ 'package.json': '{"name":"@types/demo","version":"1.0.0"}', 'index.d.ts': 'export declare const x: number;' });
    const megaBundle = writeTar([{ name: 'pkg-a@1.0.0.tgz', data: pkgA.bytes }]);

    const cache = new MemoryCache();
    let fetches = 0;
    const store = new PackageStore({
      cache,
      frameworkBundleUrl: 'https://forge.test/framework.tar',
      tarballUrl: (name, ver) => `https://forge.test/npm/${encodeURIComponent(name)}/${ver}.tgz`,
      maxEntries: 2,
      fetchImpl: (input) => {
        fetches++;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://forge.test/framework.tar') return Promise.resolve(new Response(new Uint8Array(megaBundle)));
        if (url.includes('pkg-b')) return Promise.resolve(new Response(new Uint8Array(pkgB.bytes)));
        if (url.includes('demo')) return Promise.resolve(new Response(new Uint8Array(typesPkg.bytes)));
        return Promise.resolve(new Response(null, { status: 404 }));
      },
    });

    const mfs = new MutableMemoryFileSystem();
    const report = await store.hydratePackages(mfs, '/palette', [
      { name: 'pkg-a', version: '1.0.0', depPath: 'pkg-a@1.0.0', integrity: pkgA.integrity, dirRel: 'node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a' },
      { name: 'pkg-b', version: '1.0.0', depPath: 'pkg-b@1.0.0', integrity: pkgB.integrity, dirRel: 'node_modules/.pnpm/pkg-b@1.0.0/node_modules/pkg-b' },
      { name: '@types/demo', version: '1.0.0', depPath: '@types/demo@1.0.0', integrity: typesPkg.integrity, dirRel: 'node_modules/.pnpm/@types+demo@1.0.0/node_modules/@types/demo' },
    ]);

    expect(report.fromBundle).toBe(1);
    expect(report.fromNetwork).toBe(2);
    expect(mfs.readText('/palette/node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a/index.js')).toBe('export const a = 1;');
    expect(mfs.readText('/palette/node_modules/@types/demo/index.d.ts')).toBe('export declare const x: number;');
    // LRU cap of 2 evicted pkg-a from Cache API (index entry + 2 package entries = 3 keys)
    expect(cache.store.size).toBeLessThanOrEqual(3);
    expect(fetches).toBe(3);

    // Tampered tarball must be rejected by verifyIntegrity
    await expect(verifyIntegrity(new TextEncoder().encode('tampered'), pkgA.integrity, 'pkg-a@1.0.0')).rejects.toThrow(/integrity mismatch/i);
  });
});

describe('@mosetta/browser-forge: PaletteTypeChecker', () => {
  it('resolves exports.types for third-party JS packages and updates incrementally on edits', () => {
    const req = createRequire(import.meta.url);
    const tsLibDir = nodePath.dirname(req.resolve('typescript'));
    const mfs = new MutableMemoryFileSystem();

    // Load minimal es5/esnext lib d.ts into virtual FS
    for (const file of fs.readdirSync(tsLibDir)) {
      if (file.startsWith('lib.es') && file.endsWith('.d.ts')) {
        mfs.set(`/ts-lib/${file}`, fs.readFileSync(nodePath.join(tsLibDir, file)));
      }
    }

    // Third-party JS package exposing exports.types (like dockview-react)
    mfs.writeText('/palette/node_modules/.pnpm/widget@1.0.0/node_modules/widget/package.json', JSON.stringify({
      name: 'widget',
      version: '1.0.0',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    }));
    mfs.writeText('/palette/node_modules/.pnpm/widget@1.0.0/node_modules/widget/dist/index.js', 'export const greet = (n) => "hi " + n;');
    mfs.writeText('/palette/node_modules/.pnpm/widget@1.0.0/node_modules/widget/dist/index.d.ts', 'export declare function greet(name: string): string;');

    const tileFile = '/palette/tiles/hello/hello.ts';
    mfs.writeText(tileFile, 'import { greet } from "widget";\nexport const msg: string = greet("world");\n');

    const checker = new PaletteTypeChecker({
      ts,
      fs: mfs,
      root: '/palette',
      libDir: '/ts-lib',
      typesDir: '/palette/node_modules/@types',
      resolver: {
        resolve: (spec) => (spec === 'widget' ? '/palette/node_modules/.pnpm/widget@1.0.0/node_modules/widget/dist/index.js' : null),
      },
    });

    const clean = checker.check();
    expect(clean.ok).toBe(true);
    expect(clean.diagnostics).toEqual([]);

    // Inject type error (passing number where string is required)
    mfs.writeText(tileFile, 'import { greet } from "widget";\nexport const msg: string = greet(42);\n');
    const broken = checker.check([tileFile]);
    expect(broken.ok).toBe(false);
    expect(broken.diagnostics[0]?.code).toBe(2345);
    expect(checker.formatText(broken.diagnostics)).toContain('tiles/hello/hello.ts(2,34): error TS2345');

    // Fix it incrementally
    mfs.writeText(tileFile, 'import { greet } from "widget";\nexport const msg: string = greet("fixed");\n');
    expect(checker.check([tileFile]).ok).toBe(true);
    checker.dispose();
  });
});

describe('@mosetta/browser-forge: sandboxEvaluate', () => {
  it('generates null-origin srcdoc and bridges exports + describeServer over MessageChannel', async () => {
    const html = buildSandboxSrcdoc();
    expect(html).toContain('mosetta-sandbox-init');
    expect(html).toContain('x-mosetta-describe');
    expect(html).not.toContain('document.cookie');

    const { port1, port2 } = new MessageChannel();
    port2.onmessage = (ev: MessageEvent) => {
      const { id, kind } = ev.data as { id: number; kind: string };
      if (kind === 'describeServer') {
        port2.postMessage({ id, ok: true, value: { actions: [{ name: 'ping' }], handlers: [] } });
      } else if (kind === 'describeSettings') {
        port2.postMessage({ id, ok: true, value: { type: 'object', properties: { title: { type: 'string' } } } });
      } else {
        port2.postMessage({ id, ok: true, value: { schema: { type: 'object' } } });
      }
    };

    const evaluate = createPortEvaluate(port1, 2000);
    const settingsBundle = await evaluate('export const settings = {}; export function settingsJsonSchema(s) { return s; }');
    expect(typeof settingsBundle.settingsJsonSchema).toBe('function');
    expect((settingsBundle.settingsJsonSchema as (s: unknown) => unknown)(settingsBundle.settings)).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
    });

    const settingsRes = await evaluate('export const schema = { type: "object" };');
    expect(settingsRes).toEqual({ schema: { type: 'object' } });

    const serverMod = await evaluate('/* x-mosetta-describe */ export default {};');
    const fetchFn = (serverMod.default as { fetch: (r: Request) => Promise<Response> }).fetch;
    const descRes = await fetchFn(new Request('https://build.invalid/api/server-action/describe/describe', { method: 'POST' }));
    expect(await descRes.json()).toEqual({ actions: [{ name: 'ping' }], handlers: [] });

    port1.close();
    port2.close();
  });
});
