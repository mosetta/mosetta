import { parseTar } from '@mosetta/tar';
import { describe, expect, it } from 'vitest';
import {
  createStoreForgeCache,
  frameworkBundleKeyOf,
  parseFrameworkBundleKey,
  parseNpmTarballRoute,
  releasedMetadataOf,
  resolvePaletteLockFiles,
  serveForgeFrameworkBundle,
  serveForgeNpmTarball,
} from '../src/palettes';
import type { IForgeArtifactCache, IForgePersistentStore } from '../src/palettes';

class MapForgeCache implements IForgeArtifactCache {
  readonly data = new Map<string, Uint8Array>();

  get(key: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }

  put(key: string, bytes: Uint8Array): Promise<void> {
    this.data.set(key, bytes);
    return Promise.resolve();
  }
}

describe('@mosetta/host-platform: forgeProxy', () => {
  it('validates npm tarball routes and caches immutable tarballs on first fetch', async () => {
    expect(parseNpmTarballRoute('/v1/forge/npm/%40mosetta%2Freact/0.0.35.tgz')).toEqual({ name: '@mosetta/react', version: '0.0.35' });
    expect(parseNpmTarballRoute('/v1/forge/npm/clsx/2.1.1.tgz')).toEqual({ name: 'clsx', version: '2.1.1' });
    expect(parseNpmTarballRoute('/v1/forge/npm/..%2Fetc/1.0.0.tgz')).toBeNull();
    expect(parseNpmTarballRoute('/v1/forge/npm/clsx/latest.tgz')).toBeNull();

    const cache = new MapForgeCache();
    let upstreamCalls = 0;
    const sample = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
    const fetchImpl = (input: string | URL | Request): Promise<Response> => {
      upstreamCalls++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/clsx/-/clsx-2.1.1.tgz')) return Promise.resolve(new Response(sample));
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const first = await serveForgeNpmTarball('/v1/forge/npm/clsx/2.1.1.tgz', { cache, fetchImpl });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toContain('immutable');
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(sample);
    expect(upstreamCalls).toBe(1);

    // Second request is served directly from cache with zero upstream calls
    const second = await serveForgeNpmTarball('/v1/forge/npm/clsx/2.1.1.tgz', { cache, fetchImpl });
    expect(second.status).toBe(200);
    expect(upstreamCalls).toBe(1);

    const bad = await serveForgeNpmTarball('/v1/forge/npm/bad..pkg/1.0.0.tgz', { cache, fetchImpl });
    expect(bad.status).toBe(400);
  });

  it('lazily builds and caches the fixed framework mega-bundle tar on first request', async () => {
    const key = frameworkBundleKeyOf({ framework: '0.0.35', react: '19.2.0', uiKit: '0.0.7' });
    expect(key).toBe('fw-0.0.35_r-19.2.0_ui-0.0.7.tar');
    expect(parseFrameworkBundleKey(key)).toEqual({ framework: '0.0.35', react: '19.2.0', uiKit: '0.0.7' });

    const cache = new MapForgeCache();
    let fetchCount = 0;
    const fetchImpl = (input: string | URL | Request): Promise<Response> => {
      fetchCount++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('.tgz')) return Promise.resolve(new Response(new TextEncoder().encode(`tgz:${url}`)));
      if (url.includes('@types%2Freact-dom')) {
        return Promise.resolve(Response.json({ name: '@types/react-dom', versions: { '19.2.1': { version: '19.2.1' } } }));
      }
      if (url.includes('@types%2Freact')) {
        return Promise.resolve(Response.json({ name: '@types/react', versions: { '19.2.17': { version: '19.2.17' } } }));
      }
      if (url.includes('csstype')) {
        return Promise.resolve(Response.json({ name: 'csstype', versions: { '3.1.3': { version: '3.1.3' } } }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const res1 = await serveForgeFrameworkBundle(`/v1/forge/framework/${key}`, { cache, fetchImpl });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toContain('immutable');
    const entries = parseTar(new Uint8Array(await res1.arrayBuffer())) as { name: string }[];
    const names = entries.map((e) => e.name);
    expect(names).toContain('@mosetta/react@0.0.35.tgz');
    expect(names).toContain('@mosetta/ui-kit-react@0.0.7.tgz');
    expect(names).toContain('react@19.2.0.tgz');
    expect(names).toContain('@types/react@19.2.17.tgz');
    expect(names).toContain('csstype@3.1.3.tgz');
    const firstCount = fetchCount;
    expect(firstCount).toBeGreaterThan(5);

    // Subsequent fetch hits the cached mega-bundle with 0 upstream requests
    const res2 = await serveForgeFrameworkBundle(`/v1/forge/framework/${key}`, { cache, fetchImpl });
    expect(res2.status).toBe(200);
    expect(fetchCount).toBe(firstCount);
  });

  it('resolves palette lockfiles via abbreviated metadata and builds released metadata', async () => {
    const fetchImpl = (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/clsx')) {
        return Promise.resolve(Response.json({
          name: 'clsx',
          versions: { '2.1.1': { version: '2.1.1', dist: { integrity: 'sha512-clsx211' } } },
        }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const pkg = JSON.stringify({ name: 'site', version: '0.0.1', dependencies: { clsx: '^2.1.0' } });
    const resolved = await resolvePaletteLockFiles({ 'package.json': pkg }, { fetchImpl });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.changed).toBe(true);
    expect(resolved.lockYaml).toContain('lockfileVersion');

    // Second call with matching lock skips resolution
    const unchanged = await resolvePaletteLockFiles({ 'package.json': pkg, 'pnpm-lock.yaml': resolved.lockYaml }, { fetchImpl });
    expect(unchanged).toMatchObject({ ok: true, changed: false });

    const meta = releasedMetadataOf('acme', [
      'deps/@mosetta/react@0.0.35',
      'deps/react@19.2.0',
      '@mosetta/ui-kit-react@0.0.7/__palette__/distribution',
    ], '0.0.2');
    expect(meta.frameworkBundleKey).toBe('fw-0.0.35_r-19.2.0_ui-0.0.7.tar');
    expect(meta.nextVersion).toBe('0.0.2');

    const preKey = frameworkBundleKeyOf({ framework: '0.1.0-rc.1', react: '19.2.0-canary.1', uiKit: '0.2.0-beta.2' });
    expect(preKey).toBe('fw-0.1.0-rc.1_r-19.2.0-canary.1_ui-0.2.0-beta.2.tar');
    expect(parseFrameworkBundleKey(preKey)).toEqual({ framework: '0.1.0-rc.1', react: '19.2.0-canary.1', uiKit: '0.2.0-beta.2' });

    const buildKey = frameworkBundleKeyOf({ framework: '0.1.0-rc.1+build.5', react: '19.2.0+b1', uiKit: '0.2.0+ui.1' });
    expect(buildKey).toBe('fw-0.1.0-rc.1+build.5_r-19.2.0+b1_ui-0.2.0+ui.1.tar');
    expect(parseFrameworkBundleKey(buildKey)).toEqual({ framework: '0.1.0-rc.1+build.5', react: '19.2.0+b1', uiKit: '0.2.0+ui.1' });

    const noUiBuildKey = frameworkBundleKeyOf({ framework: '0.1.0+build.1', react: '19.2.0+b2', uiKit: null });
    expect(noUiBuildKey).toBe('fw-0.1.0+build.1_r-19.2.0+b2.tar');
    expect(parseFrameworkBundleKey(noUiBuildKey)).toEqual({ framework: '0.1.0+build.1', react: '19.2.0+b2', uiKit: null });
  });

  it('persists tarballs through createStoreForgeCache (L3) and deduplicates concurrent fetches', async () => {
    const backing = new Map<string, { bytes: Uint8Array; contentType: string }>();
    let backingGets = 0;
    const persistentStore: IForgePersistentStore = {
      get(key) {
        backingGets++;
        const hit = backing.get(key);
        if (!hit) return Promise.resolve(new Response(null, { status: 404 }));
        return Promise.resolve(new Response(new Uint8Array(hit.bytes), { status: 200, headers: { 'content-type': hit.contentType } }));
      },
      put(key, body, options) {
        const bytes = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
        backing.set(key, { bytes, contentType: options?.contentType ?? 'application/octet-stream' });
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };

    const cache1 = createStoreForgeCache(persistentStore, { prefix: 'forge-cache/' });
    let upstreamHits = 0;
    const tgz = new Uint8Array([1, 2, 3, 4, 5]);
    const fetchImpl = async (): Promise<Response> => {
      upstreamHits++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(new Uint8Array(tgz), { status: 200 });
    };

    // Five concurrent cold requests deduplicate into ONE upstream npm fetch
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => serveForgeNpmTarball('/v1/forge/npm/dedupe-pkg/1.0.0.tgz', {
        cache: cache1,
        registryUrl: 'https://dedupe-registry.test',
        fetchImpl,
      })),
    );
    expect(replies.every((r) => r.status === 200)).toBe(true);
    expect(upstreamHits).toBe(1);
    expect(backing.has('forge-cache/npm/dedupe-pkg@1.0.0.tgz')).toBe(true);

    // A fresh cold process (empty L1) hits L3 persistent store with ZERO upstream fetches
    const cache2 = createStoreForgeCache(persistentStore, { prefix: 'forge-cache/' });
    const afterRestart = await serveForgeNpmTarball('/v1/forge/npm/dedupe-pkg/1.0.0.tgz', {
      cache: cache2,
      registryUrl: 'https://dedupe-registry.test',
      fetchImpl,
    });
    expect(afterRestart.status).toBe(200);
    expect(new Uint8Array(await afterRestart.arrayBuffer())).toEqual(tgz);
    expect(upstreamHits).toBe(1);
    expect(backingGets).toBeGreaterThanOrEqual(1);
  });
});
