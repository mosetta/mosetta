import { afterEach, describe, expect, it } from 'vitest';
import {
  DEPS_INDEX_KEY,
  STORE_INDEX_KEY,
  buildSideCatalog,
  isPaletteAllowedKey,
  parseDepsIndex,
  parseReleaseManifest,
  parseStoreIndex,
  releaseManifestKeyOf,
} from '../../core/src/catalog.mjs';
import { checkPaletteBuild, planRelease, release, sriOf } from '../../build/src/release.mjs';
import { codeIoKeyAllowed } from '../../host-platform/src/authorities/codeIo';
import { enrichDescriptorsWithSettings, readStoreCatalog, readStoreReleasedIds } from '../../host-platform/src/palettes/storeCatalogReader';
import { providersFor } from '../../host-platform/src/platform/provisioning';
import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '../../stores/src/releaseContract.mjs';
import { SqlRegistry } from '../../tenancy/src/tenancy';
import { d1Like, migrated } from '../tenancy/sqlite';
import type { DatabaseSync } from 'node:sqlite';

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
});

function createMemStore(initial: Record<string, string | Uint8Array> = {}, options: {
  onBeforePut?: (key: string, attempt: number) => void;
} = {}) {
  const objects = new Map<string, { body: Uint8Array; etag: string }>();
  const putCounts = new Map<string, number>();
  let seq = 1;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  for (const [k, v] of Object.entries(initial)) {
    objects.set(k, { body: typeof v === 'string' ? enc.encode(v) : v, etag: `"etag-${seq++}"` });
  }
  return {
    objects,
    putCounts,
    readJson: (key: string) => {
      const hit = objects.get(key);
      return hit ? JSON.parse(dec.decode(hit.body)) : null;
    },
    readText: (key: string) => {
      const hit = objects.get(key);
      return hit ? dec.decode(hit.body) : null;
    },
    get: (key: string) => {
      const hit = objects.get(key);
      const response = hit ? new Response(hit.body as BodyInit, { headers: { etag: hit.etag } }) : new Response(null, { status: 404 });
      return Promise.resolve(key === RELEASE_STORE_CONTRACT_KEY ? declareAtomicReleaseStore(response) : response);
    },
    put: (key: string, body: string | Uint8Array, opts: { ifNoneMatch?: string; ifMatch?: string } = {}) => {
      const attempt = (putCounts.get(key) ?? 0) + 1;
      putCounts.set(key, attempt);
      options.onBeforePut?.(key, attempt);
      const existing = objects.get(key);
      if (opts.ifNoneMatch === '*' && existing) return Promise.resolve(new Response(null, { status: 412 }));
      if (opts.ifMatch && (!existing || existing.etag !== opts.ifMatch)) {
        return Promise.resolve(new Response(null, { status: 412 }));
      }
      const etag = `"etag-${seq++}"`;
      objects.set(key, { body: typeof body === 'string' ? enc.encode(body) : body, etag });
      return Promise.resolve(new Response(null, { status: 200, headers: { etag } }));
    },
  };
}

describe('project-scoped code store & three-tier catalog invariants', () => {
  it('strips settings/telemetryEvents from manifests, emits minified three-tier files, and lazily loads settings from .component.json', async () => {
    const schema = {
      type: 'object',
      description: 'Hero banner configuration',
      properties: { title: { type: 'string' } },
    };
    const tileEvents = [{ name: 'hero.clicked', fields: { id: { type: 'string' } } }];
    const paletteEvents = [{ name: 'acme.loaded', fields: { ok: { type: 'boolean' } } }];

    const fullEntities = [
      {
        id: '@acme/shop@1.0.0/__palette__/distribution',
        reference: { type: 'distribution', namespace: '@acme/shop', version: '1.0.0' },
        title: 'Acme Shop',
        paletteTelemetryEvents: paletteEvents,
      },
      {
        id: '@acme/shop@1.0.0/hero/component',
        reference: { type: 'component', namespace: '@acme/shop', name: 'hero', version: '1.0.0' },
        dependencies: ['deps/tiny-util@1.0.0'],
        assets: [],
        integrity: 'sha256-hero',
        settings: schema,
        telemetryEvents: tileEvents,
      },
      {
        id: '@acme/shop@1.0.0/hero/editor',
        reference: { type: 'editor', namespace: '@acme/shop', name: 'hero', version: '1.0.0' },
        dependencies: [],
        assets: [],
        integrity: 'sha256-hero-ed',
      },
      {
        id: 'deps/tiny-util@1.0.0',
        reference: { type: 'package', specifier: 'tiny-util', version: '1.0.0' },
        dependencies: [],
        assets: [],
        integrity: 'sha256-util',
      },
    ];

    const built = buildSideCatalog(fullEntities);
    const manifest = built.manifests.get(releaseManifestKeyOf('@acme/shop', '1.0.0'))!;
    expect(manifest).toBeDefined();
    const heroEntry = manifest.entities.find((e) => e.id === '@acme/shop@1.0.0/hero/component') as Record<string, unknown>;
    expect(heroEntry.settings).toBeUndefined();
    expect(heroEntry.telemetryEvents).toBeUndefined();
    expect(heroEntry.hasSettings).toBe(true);
    expect(heroEntry.hasTelemetryEvents).toBe(true);
    expect(heroEntry.hasEditor).toBe(true);
    expect(heroEntry.summary).toBe('Hero banner configuration');
    const distEntry = manifest.entities.find((e) => e.id === '@acme/shop@1.0.0/__palette__/distribution') as Record<string, unknown>;
    expect(distEntry.paletteTelemetryEvents).toBeUndefined();
    expect(distEntry.hasPaletteTelemetryEvents).toBe(true);
    // Transitive dep is embedded inside the immutable release manifest.
    expect(manifest.entities.some((e) => e.id === 'deps/tiny-util@1.0.0')).toBe(true);

    // Lazy settings enrichment reads only <tileBase>.component.json for referenced tiles.
    const fetchedKeys: string[] = [];
    const store = createMemStore({
      [STORE_INDEX_KEY]: JSON.stringify(built.index),
      [DEPS_INDEX_KEY]: JSON.stringify(built.depsIndex),
      [releaseManifestKeyOf('@acme/shop', '1.0.0')]: JSON.stringify(manifest),
      '@acme/shop@1.0.0/hero/hero.component.json': JSON.stringify({
        id: '@acme/shop@1.0.0/hero/component',
        settings: schema,
      }),
    });
    const fetchImpl: typeof fetch = (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const key = url.pathname.replace(/^\/projects\/acme\//, '');
      fetchedKeys.push(key);
      return store.get(key);
    };
    const providers = [
      {
        name: 'acme-public',
        source: 'acme',
        palettes: ['@acme/shop'],
        store: 'public-code' as const,
        intent: 'read' as const,
        connector: { transport: 'web' as const, url: 'https://code.test/projects/acme/' },
      },
    ];
    const catalog = await readStoreCatalog(store, { allowedPalettes: new Set(['@acme/shop']) });
    expect(catalog).not.toBeNull();
    const enriched = await enrichDescriptorsWithSettings(providers, catalog!.map((d) => ({ ...d, provider: 'acme' })), {
      refs: ['@acme/shop@1.0.0/hero'],
      fetchImpl,
    });
    expect(fetchedKeys).toEqual(['@acme/shop@1.0.0/hero/hero.component.json']);
    const enrichedHero = enriched.find((d) => d.id === '@acme/shop@1.0.0/hero/component');
    expect(enrichedHero?.settings).toEqual(schema);
  });

  it('reuses shared deps/ across two palettes in one project store via deps/index.json and survives CAS races on index.json', async () => {
    const enc = new TextEncoder();
    const depBytes = enc.encode('export const shared = 42;');
    const depSri = await sriOf(depBytes);
    const tileABytes = enc.encode('export default function A() { return 1; }');
    const tileASri = await sriOf(tileABytes);
    const tileBBytes = enc.encode('export default function B() { return 2; }');
    const tileBSri = await sriOf(tileBBytes);

    const depDescriptor = {
      id: 'deps/tiny-util@1.0.0',
      reference: { type: 'package', specifier: 'tiny-util', version: '1.0.0' },
      dependencies: [],
      assets: [],
      integrity: depSri,
    };

    const stores = {
      public: createMemStore(),
      private: createMemStore(),
    };

    // 1. First palette (@acme/kit-a) uploads its tile and shared deps/tiny-util@1.0.0.
    const kitAInput = {
      catalogs: {
        public: [
          {
            id: '@acme/kit-a@1.0.0/card/component',
            reference: { type: 'component', namespace: '@acme/kit-a', name: 'card', version: '1.0.0' },
            dependencies: ['deps/tiny-util@1.0.0'],
            assets: [],
            integrity: tileASri,
          },
          depDescriptor,
        ],
        private: [],
      },
      files: {
        public: [
          '@acme/kit-a@1.0.0/card/card.component.js',
          'deps/tiny-util@1.0.0/tiny-util@1.0.0.js',
        ],
        private: [],
      },
      read: (side: string, key: string) => {
        if (side !== 'public') return Promise.resolve(null);
        if (key === '@acme/kit-a@1.0.0/card/card.component.js') return Promise.resolve(tileABytes);
        if (key === 'deps/tiny-util@1.0.0/tiny-util@1.0.0.js') return Promise.resolve(depBytes);
        return Promise.resolve(null);
      },
    };
    const rA = await release(stores, kitAInput);
    expect(rA.fresh).toEqual(expect.arrayContaining(['@acme/kit-a@1.0.0', 'tiny-util@1.0.0']));
    // Verify minified JSON in index.json, deps/index.json, manifest.json (no pretty indentation).
    expect(stores.public.readText(STORE_INDEX_KEY)).not.toContain('\n');
    expect(stores.public.readText(DEPS_INDEX_KEY)).not.toContain('\n');
    expect(stores.public.readText(releaseManifestKeyOf('@acme/kit-a', '1.0.0'))).not.toContain('\n');

    // Released IDs read from index.json + deps/index.json contain both @acme/kit-a and deps/tiny-util@1.0.0.
    const releasedIds = await readStoreReleasedIds(stores.public);
    expect(releasedIds).toEqual(expect.arrayContaining([
      '@acme/kit-a@1.0.0/__palette__/distribution',
      'deps/tiny-util@1.0.0',
    ]));

    // 2. Second palette (@acme/kit-b) in the SAME project store plans & releases:
    //    deps/tiny-util@1.0.0 is already in deps/index.json -> NOT re-uploaded, yet embedded in kit-b manifest!
    const kitBInput = {
      catalogs: {
        public: [
          {
            id: '@acme/kit-b@1.0.0/badge/component',
            reference: { type: 'component', namespace: '@acme/kit-b', name: 'badge', version: '1.0.0' },
            dependencies: ['deps/tiny-util@1.0.0'],
            assets: [],
            integrity: tileBSri,
          },
          depDescriptor,
        ],
        private: [],
      },
      files: {
        public: [
          '@acme/kit-b@1.0.0/badge/badge.component.js',
          'deps/tiny-util@1.0.0/tiny-util@1.0.0.js',
        ],
        private: [],
      },
      read: (side: string, key: string) => {
        if (side !== 'public') return Promise.resolve(null);
        if (key === '@acme/kit-b@1.0.0/badge/badge.component.js') return Promise.resolve(tileBBytes);
        if (key === 'deps/tiny-util@1.0.0/tiny-util@1.0.0.js') return Promise.resolve(depBytes);
        return Promise.resolve(null);
      },
    };
    const planB = await planRelease(stores, kitBInput);
    expect(planB.fresh).toEqual(['@acme/kit-b@1.0.0']);
    expect(planB.need.public).toEqual(['@acme/kit-b@1.0.0/badge/badge.component.js']);
    expect(planB.need.public).not.toContain('deps/tiny-util@1.0.0/tiny-util@1.0.0.js');

    const rB = await release(stores, kitBInput);
    expect(rB.fresh).toEqual(['@acme/kit-b@1.0.0']);
    // Shared dep was uploaded only once (by kit-a).
    expect(stores.public.putCounts.get('deps/tiny-util@1.0.0/tiny-util@1.0.0.js')).toBe(1);
    const indexAfterB = parseStoreIndex(stores.public.readJson(STORE_INDEX_KEY));
    expect(Object.keys(indexAfterB?.palettes ?? {}).sort()).toEqual(['@acme/kit-a', '@acme/kit-b']);
    const manifestB = parseReleaseManifest(stores.public.readJson(releaseManifestKeyOf('@acme/kit-b', '1.0.0')));
    expect(manifestB?.entities.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining([
      '@acme/kit-b@1.0.0/badge/component',
      'deps/tiny-util@1.0.0',
    ]));

    // 3. Simulated concurrent CAS race on index.json: while kit-c pushes, kit-d commits index.json first ->
    //    kit-c gets 412, retries, re-reads index.json, and merges BOTH without clobbering kit-d.
    let injectedRace = false;
    const racingPublic = createMemStore(
      Object.fromEntries([...stores.public.objects.entries()].map(([k, v]) => [k, v.body])),
      {
        onBeforePut: (key) => {
          if (key === STORE_INDEX_KEY && !injectedRace) {
            injectedRace = true;
            const current = parseStoreIndex(racingPublic.readJson(STORE_INDEX_KEY))!;
            const raced = {
              ...current,
              palettes: { ...current.palettes, '@acme/kit-d': { latest: '1.0.0', versions: ['1.0.0'] } },
            };
            racingPublic.objects.set(STORE_INDEX_KEY, {
              body: enc.encode(JSON.stringify(raced)),
              etag: '"etag-concurrent-kit-d"',
            });
          }
        },
      },
    );
    const racingStores = { public: racingPublic, private: createMemStore() };
    const tileCBytes = enc.encode('export default function C() { return 3; }');
    const tileCSri = await sriOf(tileCBytes);
    const rC = await release(racingStores, {
      catalogs: {
        public: [{
          id: '@acme/kit-c@1.0.0/tile/component',
          reference: { type: 'component', namespace: '@acme/kit-c', name: 'tile', version: '1.0.0' },
          dependencies: [],
          assets: [],
          integrity: tileCSri,
        }],
        private: [],
      },
      files: { public: ['@acme/kit-c@1.0.0/tile/tile.component.js'], private: [] },
      read: () => Promise.resolve(tileCBytes),
    });
    expect(injectedRace).toBe(true);
    expect('attempts' in rC ? rC.attempts : 0).toBe(2);
    const mergedIndex = parseStoreIndex(racingPublic.readJson(STORE_INDEX_KEY));
    expect(Object.keys(mergedIndex?.palettes ?? {}).sort()).toEqual([
      '@acme/kit-a',
      '@acme/kit-b',
      '@acme/kit-c',
      '@acme/kit-d',
    ]);
    const depsAfter = parseDepsIndex(racingPublic.readJson(DEPS_INDEX_KEY));
    expect(depsAfter?.entries['deps/tiny-util@1.0.0']?.integrity).toBe(depSri);
  });

  it('enforces per-palette write isolation and append-only If-None-Match guards in shared project stores', () => {
    // Catalog helper checks
    expect(isPaletteAllowedKey('@acme/kit-a', '@acme/kit-a@1.0.0/card/card.component.js', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', '@acme/kit-a@1.0.0/manifest.json', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', 'prefabs/@acme/kit-a/hero.json', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', 'deps/react@19.2.0/react@19.2.0.js', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', 'deps/index.json', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', 'index.json', 'release')).toBe(true);
    expect(isPaletteAllowedKey('@acme/kit-a', '@acme/kit-b@1.0.0/card/card.component.js', 'release')).toBe(false);
    expect(isPaletteAllowedKey('@acme/kit-a', 'prefabs/@acme/kit-b/hero.json', 'release')).toBe(false);

    // CodeIo key boundary + append-only If-None-Match enforcement
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/kit-a@1.0.0/card/card.component.js', { palette: '@acme/kit-a' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/kit-a@1.0.0/card/card.component.js', { palette: '@acme/kit-a', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', '@acme/kit-b@1.0.0/card/card.component.js', { palette: '@acme/kit-a', ifNoneMatch: '*' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/react@19.2.0/react@19.2.0.js', { palette: '@acme/kit-a' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/react@19.2.0/react@19.2.0.js', { palette: '@acme/kit-a', ifNoneMatch: '*' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/kit-a' })).toBe(false);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/kit-a', side: 'public', ifMatch: '"etag-1"' })).toBe(true);
    expect(codeIoKeyAllowed('release.push', 'PUT', 'deps/index.json', { palette: '@acme/kit-a', side: 'private', ifNoneMatch: '*' })).toBe(false);

    // Draft isolation under drafts/<pkg>/<draftId>/
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/@acme/kit-a/pr-1/manifest.json', { palette: '@acme/kit-a' })).toBe(true);
    expect(codeIoKeyAllowed('draft.add', 'PUT', 'drafts/@acme/kit-b/pr-1/manifest.json', { palette: '@acme/kit-a' })).toBe(false);

    // Source isolation under sources/<pkg>/ + append-only sources/blobs/*
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/@acme/kit-a/head.json', { palette: '@acme/kit-a' })).toBe(true);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/@acme/kit-b/head.json', { palette: '@acme/kit-a' })).toBe(false);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/blobs/aa/bb', { palette: '@acme/kit-a' })).toBe(false);
    expect(codeIoKeyAllowed('sources.write', 'PUT', 'sources/blobs/aa/bb', { palette: '@acme/kit-a', ifNoneMatch: '*' })).toBe(true);

    // checkPaletteBuild rejects foreign file keys even if catalog descriptors look clean
    expect(() => checkPaletteBuild(
      {
        public: [{ id: '@acme/kit-a@1.0.0/card/component', reference: { type: 'component' }, integrity: 'sha256-a' }],
        private: [],
      },
      '@acme/kit-a',
      { public: ['@acme/kit-a@1.0.0/card/card.component.js', '@acme/kit-b@1.0.0/evil/evil.component.js'], private: [] },
    )).toThrow(/outside palette @acme\/kit-a's allowed paths/);
  });

  it('deduplicates shared project code-store connectors with palettes[] filter in providersFor', () => {
    const template = [
      { name: 'platform', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/projects/platform/' } },
      { name: 'palette-cdn', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/projects/{subdomain}/' } },
      { name: 'palette-priv', store: 'private-code' as const, intent: 'read' as const, connector: { transport: 's3' as const, endpoint: 'https://s3.test/', bucket: 'priv', prefix: 'projects/{subdomain}/' } },
    ];
    const resolved = providersFor(template, {
      id: 'proj_acme',
      subdomain: 'acme',
      namespace: 'acme',
      status: 'active',
      ready: true,
      mode: 'shared',
      storage: { bucket: null, prefix: 'projects/proj_acme/' },
      publicOrigin: null,
      disabledDistributions: [],
      palettes: ['@acme/kit-a', '@acme/kit-b', '@other/widget'],
      servedPalettes: [],
      paletteOwners: {
        '@acme/kit-a': 'acme',
        '@acme/kit-b': 'acme',
        '@other/widget': 'other-org',
      },
      createdAt: '2026-12-01T00:00:00Z',
    });

    const pubPalettes = resolved.filter((p) => p.store === 'public-code' && p.name !== 'platform');
    expect(pubPalettes).toHaveLength(2);
    const acmeConn = pubPalettes.find((p) => p.source === 'acme');
    const otherConn = pubPalettes.find((p) => p.source === 'other-org');
    expect(acmeConn?.palettes).toEqual(['@acme/kit-a', '@acme/kit-b']);
    expect((acmeConn!.connector as { url: string }).url).toBe('https://code.test/projects/acme/');
    expect(otherConn?.palettes).toEqual(['@other/widget']);
    expect((otherConn!.connector as { url: string }).url).toBe('https://code.test/projects/other-org/');
  });

  it('forbids renaming projects.subdomain via SQLite trigger and blocks reusing retired subdomains until cleanup completes', async () => {
    const raw = migrated();
    openDbs.push(raw);
    const sql = d1Like(raw);
    const registry = new SqlRegistry(sql);

    const owner = await registry.signIn({ issuer: 'https://auth.test', subject: 'u1', login: 'alice' });
    const created = await registry.create({
      subdomain: 'immutable-site',
      owner: { id: owner.id },
      newcomerLimit: 5,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected project created');

    // SQLite BEFORE UPDATE trigger forbids any change to projects.subdomain
    expect(() => {
      raw.prepare('UPDATE projects SET subdomain = ? WHERE id = ?').run('renamed-site', created.project.id);
    }).toThrow(/Project subdomain is immutable/);

    // Updating non-subdomain columns still works cleanly
    expect(() => {
      raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(created.project.id);
    }).not.toThrow();

    // Retirement tombstone blocks reusing a retired project's subdomain in SqlRegistry.create
    raw.exec('PRAGMA foreign_keys = OFF; DROP TRIGGER project_retirement_commit; DROP TRIGGER project_retirements_retained;');
    await registry.remove(created.project.id);
    raw.prepare(
      'INSERT INTO project_retirements (project_id, retirement_id, nonce, person_id, credential_key, original_proof, authority_json, request_digest, descriptor_json, subdomain, namespace, retired_at_ms) '
      + 'VALUES (?, ?, ?, ?, ?, \'{}\', \'{}\', ?, \'{}\', ?, ?, ?)',
    ).run(
      created.project.id,
      'ret_1',
      'nonce_1',
      owner.id,
      'cred_1',
      'digest_1',
      'immutable-site',
      'immutable-site',
      Date.now(),
    );

    const blocked = await registry.create({
      subdomain: 'immutable-site',
      owner: { id: owner.id },
      newcomerLimit: 5,
    });
    expect(blocked).toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });

    // Once prefix cleanup finishes and retirement row is removed, subdomain can be allocated again
    raw.prepare('DELETE FROM project_retirements WHERE project_id = ?').run(created.project.id);
    const allowed = await registry.create({
      subdomain: 'immutable-site',
      owner: { id: owner.id },
      newcomerLimit: 5,
    });
    expect(allowed.ok).toBe(true);
  });
});
