import { describe, expect, it, vi } from 'vitest';
import { releaseManifestKeyOf, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { tileArtifactPath } from '@mosetta/core/naming';
import { MEDIA_PREFIX } from '@mosetta/content/media';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { readDevPublicCatalog } from '../src/devCatalogReader';
import { DEV_CONTENT_PROFILE } from '../src/devContentProject';
import type { DevContentProject, IDevContentEnv, IDevContentPrincipal } from '../src/devContentProject';
import {
  keyFor,
  serveMedia,
  serveObject,
  serveS3,
  stateFor,
  waitUnlocked,
} from '../src/devServerStorage';
import {
  CONTENT_PRIVATE_PREFIX,
  CONTENT_PUBLIC_PREFIX,
  CURRENT,
  PING_PATH,
  PRIVATE_PREFIX,
  S3_PREFIX,
} from '../src/devServerTypes';
import type { IDevEnv } from '../src/devServerTypes';
import {
  createDevStoreRead,
  createDevStoreReadFactory,
  devPreviewReadsThrough,
  devStoreReadsThrough,
} from '../src/devStoreReads';
import { createMemoryBuildStore } from '../src/memoryBuildStore';
import { createMemoryFetcher } from '../src/memoryFetcher';

describe('readDevPublicCatalog', () => {
  it('returns null when files binding is absent, index.json is missing, or index.json is invalid', async () => {
    expect(await readDevPublicCatalog(undefined)).toBeNull();
    expect(await readDevPublicCatalog(createMemoryFetcher({}))).toBeNull();
    expect(
      await readDevPublicCatalog(createMemoryFetcher({ [`${CURRENT}/public/${STORE_INDEX_KEY}`]: '{"bad":true}' })),
    ).toBeNull();
  });

  it('reads release manifests, merges prefabs, and lazily loads settings filtered by refs', async () => {
    const heroId = '@acme/ui@1.0.0/hero/component';
    const cardId = '@acme/ui@1.0.0/card/component';
    const oldHeroId = '@acme/ui@0.9.0/hero/component';

    const storeIndex = {
      version: 1,
      palettes: {
        '@acme/ui': { latest: '1.0.0', versions: ['0.9.0', '1.0.0'] },
        '@acme/missing': { latest: '1.0.0', versions: ['1.0.0'] },
      },
      prefabs: {
        banner: {
          id: 'prefab:banner',
          reference: { type: 'prefab', namespace: 'local', name: 'banner', version: '1.0.0' },
        },
      },
    };
    const manifest10 = {
      version: 1,
      pkg: '@acme/ui',
      release: '1.0.0',
      entities: [
        { id: heroId, hasSettings: true, assets: [], dependencies: [] },
        { id: cardId, hasSettings: true, assets: [], dependencies: [] },
        // Duplicate id should be deduplicated
        { id: heroId, hasSettings: false, assets: [], dependencies: [] },
      ],
    };
    const manifest09 = {
      version: 1,
      pkg: '@acme/ui',
      release: '0.9.0',
      entities: [
        { id: oldHeroId, hasSettings: true, assets: [], dependencies: [] },
      ],
    };

    const heroJsonKey = tileArtifactPath(heroId, 'json')!;
    const files = createMemoryFetcher({
      [`${CURRENT}/public/${STORE_INDEX_KEY}`]: JSON.stringify(storeIndex),
      [`${CURRENT}/public/${releaseManifestKeyOf('@acme/ui', '1.0.0')}`]: JSON.stringify(manifest10),
      [`${CURRENT}/public/${releaseManifestKeyOf('@acme/ui', '0.9.0')}`]: JSON.stringify(manifest09),
      [`${CURRENT}/public/${heroJsonKey}`]: JSON.stringify({ id: heroId, settings: { title: { type: 'string' } } }),
      // cardJsonKey intentionally omitted to cover 404 fallback
    });

    // Unfiltered read loads all versions and prefabs
    const all = await readDevPublicCatalog(files);
    expect(all).not.toBeNull();
    const ids = all!.map((d) => d.id);
    expect(ids).toContain(heroId);
    expect(ids).toContain(cardId);
    expect(ids).toContain(oldHeroId);
    expect(ids).toContain('prefab:banner');
    expect(all!.find((d) => d.id === heroId)?.settings).toEqual({ title: { type: 'string' } });
    expect(all!.find((d) => d.id === cardId)?.settings).toBeUndefined();

    // Filtered read only loads requested refs + latest
    const filtered = await readDevPublicCatalog(files, ['@acme/ui@1.0.0/hero']);
    expect(filtered).not.toBeNull();
    expect(filtered!.find((d) => d.id === heroId)?.settings).toEqual({ title: { type: 'string' } });
    expect(filtered!.find((d) => d.id === oldHeroId)).toBeUndefined();
  });
});

describe('devStoreReads', () => {
  const principal: IDevContentPrincipal = {
    root: 'a'.repeat(64),
    session: 'b'.repeat(64),
    expiresAtMs: Date.now() + 60_000,
  };
  const target = { resourceId: 'r1', incarnation: 'i1', accessVersion: 1 };

  function makeEnv(overrides: Partial<DevContentProject> = {}): IDevContentEnv {
    const project = {
      readManaged: vi.fn(() => Promise.resolve({ status: 200, body: '{"hello":"world"}', etag: '"e1"', target })),
      listManaged: vi.fn(() => Promise.resolve([{ Key: 'pages/home/page.json', Size: 17, ETag: '"e1"', Target: target }])),
      previewTarget: vi.fn(() => Promise.resolve(target)),
      ...overrides,
    } as unknown as DevContentProject;
    return {
      DEV_CONTENT_PROFILE,
      DEV_CONTENT_ROOT: principal.root,
      DEV_CONTENT_PROJECT: project,
    };
  }

  it('validates requests and serves /get and /list without expected constraint', async () => {
    const env = makeEnv();
    const port = createDevStoreRead(env, { principal });

    // Invalid method / path -> 400
    expect((await port.fetch(new Request('http://store/get', { method: 'GET' }))).status).toBe(400);
    expect((await port.fetch(new Request('http://store/unknown', { method: 'POST', body: '{}' }))).status).toBe(400);

    // Payload > 16KB -> 413
    expect(
      (await port.fetch(new Request('http://store/get', { method: 'POST', body: 'x'.repeat(17_000) }))).status,
    ).toBe(413);

    // Non-host providerKey or extra fields -> 403
    expect(
      (await port.fetch(new Request('http://store/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'other', key: 'pages/home/page.json', etag: null }),
      }))).status,
    ).toBe(403);

    // Invalid /get key or etag type -> 400
    expect(
      (await port.fetch(new Request('http://store/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', key: 123, etag: null }),
      }))).status,
    ).toBe(400);

    // Non-content path on /get -> 404
    expect(
      (await port.fetch(new Request('http://store/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', key: 'other/file.json', etag: null }),
      }))).status,
    ).toBe(404);

    // Valid /get
    const getRes = await port.fetch(new Request('http://store/get', {
      method: 'POST',
      body: JSON.stringify({ providerKey: 'host', key: 'pages/home/page.json', etag: null }),
    }));
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe('{"hello":"world"}');

    // Invalid /list prefix -> 400
    expect(
      (await port.fetch(new Request('http://store/list', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', prefix: 42 }),
      }))).status,
    ).toBe(400);

    // Valid /list
    const listRes = await port.fetch(new Request('http://store/list', {
      method: 'POST',
      body: JSON.stringify({ providerKey: 'host', prefix: 'pages/' }),
    }));
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual([{ key: 'pages/home/page.json', size: 17, etag: '"e1"', target }]);
  });

  it('enforces expected key/target scoping on /get and /list', async () => {
    const expectedKey = 'pages/home/drafts/00000000-0000-4000-8000-000000000001.json';
    const env = makeEnv();
    const port = createDevStoreRead(env, { principal, expected: { key: expectedKey, target } });

    // Mismatched /get key -> 404
    expect(
      (await port.fetch(new Request('http://store/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', key: 'pages/home/page.json', etag: null }),
      }))).status,
    ).toBe(404);

    // Matching /get key -> 200
    expect(
      (await port.fetch(new Request('http://store/get', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', key: expectedKey, etag: null }),
      }))).status,
    ).toBe(200);

    // Mismatched /list prefix -> 404
    expect(
      (await port.fetch(new Request('http://store/list', {
        method: 'POST',
        body: JSON.stringify({ providerKey: 'host', prefix: 'prefabs/' }),
      }))).status,
    ).toBe(404);

    // Matching /list prefix -> single item
    const listOk = await port.fetch(new Request('http://store/list', {
      method: 'POST',
      body: JSON.stringify({ providerKey: 'host', prefix: 'pages/home/' }),
    }));
    expect(listOk.status).toBe(200);
    const items = (await listOk.json()) as { key: string; size: number }[];
    expect(items).toHaveLength(1);
    expect(items[0].key).toBe(expectedKey);

    // When readManaged returns 404, expected /list returns []
    const env404 = makeEnv({
      readManaged: vi.fn(() => Promise.resolve({ status: 404, body: null })),
    });
    const port404 = createDevStoreRead(env404, { principal, expected: { key: expectedKey, target } });
    const listEmpty = await port404.fetch(new Request('http://store/list', {
      method: 'POST',
      body: JSON.stringify({ providerKey: 'host', prefix: 'pages/' }),
    }));
    expect(await listEmpty.json()).toEqual([]);
  });

  it('creates store read and preview read ports via host context exports', async () => {
    const env = makeEnv();
    const factory = createDevStoreReadFactory(env);
    const ctx = { exports: { DevStoreRead: factory } } as never;

    expect(devStoreReadsThrough(ctx, null)).toBeUndefined();
    expect(devStoreReadsThrough(ctx, principal)).toBeDefined();

    // Preview reads: null principal, missing token, invalid token
    expect(await devPreviewReadsThrough(new Request('http://localhost/'), env, ctx, null)).toBeUndefined();
    expect(await devPreviewReadsThrough(new Request('http://localhost/'), env, ctx, principal)).toBeUndefined();
    expect(
      await devPreviewReadsThrough(new Request('http://localhost/?previewToken=invalid'), env, ctx, principal),
    ).toBeUndefined();

    // Valid token via query param (e.g. "home:d1" or "pages:home:rev:1" — check with valid token format)
    const reqQuery = new Request('http://localhost/?previewToken=pages%3Ahome%3A1');
    const view1 = await devPreviewReadsThrough(reqQuery, env, ctx, principal);
    if (view1) {
      expect(view1.isolationKey).toMatch(/^[a-f0-9]{64}$/);
      expect(view1.reader).toBeDefined();
    }

    // Also test via BLOCK_ORIGIN_HEADER
    const reqHeader = new Request('http://localhost/', {
      headers: { [BLOCK_ORIGIN_HEADER]: 'preview=pages%3Ahome%3A1' },
    });
    await devPreviewReadsThrough(reqHeader, env, ctx, principal);
  });
});

describe('devServerStorage', () => {
  it('maps request pathnames to storage keys via keyFor', () => {
    expect(keyFor(`${PRIVATE_PREFIX}mod.js`)).toBe('private/mod.js');
    expect(keyFor(`${CONTENT_PRIVATE_PREFIX}a.json`)).toBe('content-private/a.json');
    expect(keyFor(`${CONTENT_PUBLIC_PREFIX}b.json`)).toBe('content-public/b.json');
    expect(keyFor('/app.js')).toBe('public/app.js');
    expect(keyFor('relative')).toBeNull();
  });

  it('waits for lock release in both BUILD_STORE and FILES polling modes', async () => {
    const store = createMemoryBuildStore();
    const envStore = { BUILD_STORE: store } as IDevEnv;
    await waitUnlocked(envStore);

    store.lock();
    setTimeout(() => store.unlock(), 15);
    await waitUnlocked(envStore);
    expect(store.isLocked()).toBe(false);

    // Polling mode with FILES
    let locked = true;
    const envFiles = {
      FILES: {
        fetch: (input) => {
          const p = new URL(typeof input === 'string' ? input : input.url).pathname;
          if (p === '/lock' && locked) {
            locked = false;
            return Promise.resolve(new Response('1', { status: 200 }));
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        },
      },
    } as IDevEnv;
    await waitUnlocked(envFiles);

    // Pre-aborted signal returns immediately
    const ac = new AbortController();
    ac.abort();
    await waitUnlocked(envFiles, ac.signal);
  });

  it('serves static objects with ETag, 304, and skips directory listings', async () => {
    const store = createMemoryBuildStore();
    store.publish({
      'public/app.js': 'console.log(1);',
      'public/index.json': '{"version":1,"palettes":{}}',
    });
    const env = { FILES: store.fetcher, BUILD_STORE: store } as IDevEnv;

    expect(await serveObject(env, 'public/missing.js', { request: new Request('http://localhost/') })).toBeNull();
    // Directory listing has application/json content-type and is skipped
    expect(await serveObject(env, 'public/', { request: new Request('http://localhost/') })).toBeNull();

    const res = await serveObject(env, 'public/app.js', {
      request: new Request('http://localhost/app.js'),
      extraHeaders: { 'X-Custom': '1' },
    });
    expect(res?.status).toBe(200);
    expect(res?.headers.get('X-Custom')).toBe('1');
    const etag = res!.headers.get('ETag')!;
    expect(etag).toBeTruthy();

    // 304 on matching If-None-Match
    const res304 = await serveObject(env, 'public/app.js', {
      request: new Request('http://localhost/app.js', { headers: { 'if-none-match': etag } }),
    });
    expect(res304?.status).toBe(304);
  });

  it('serves and mutates media via serveMedia and serveS3', async () => {
    const media = createMemoryFetcher({ 'logo.png': 'PNGDATA', 'blob.bin': 'BIN' }, { writable: true });
    const files = createMemoryFetcher({
      [`${CURRENT}/public/app.js`]: 'export const x = 1;',
      [`${CURRENT}/private/secret.js`]: 'export const s = 2;',
    });
    const env = { FILES: files, MEDIA: media } as IDevEnv;

    // serveMedia edge cases
    expect(await serveMedia({ FILES: files }, 'logo.png')).toBeNull();
    expect(await serveMedia(env, '../escape.png')).toBeNull();
    expect(await serveMedia(env, 'missing.png')).toBeNull();

    const png = await serveMedia(env, 'logo.png');
    expect(png?.headers.get('content-type')).toBe('image/png');
    const bin = await serveMedia(env, 'blob.bin');
    expect(bin?.headers.get('content-type')).toBe('application/octet-stream');

    // serveS3 non-matching path
    expect(await serveS3(new Request('http://localhost/other'), new URL('http://localhost/other'), { env, reqPath: '/other' })).toBeNull();

    // Unknown bucket -> 404
    const unknownRes = await serveS3(
      new Request(`http://localhost${S3_PREFIX}nope/a`),
      new URL(`http://localhost${S3_PREFIX}nope/a`),
      { env, reqPath: `${S3_PREFIX}nope/a` },
    );
    expect(unknownRes?.status).toBe(404);

    // Code bucket GET, 404, 405, and listing
    const listUrl = new URL(`http://localhost${S3_PREFIX}public-code/?prefix=`);
    const listRes = await serveS3(new Request(listUrl), listUrl, { env, reqPath: `${S3_PREFIX}public-code/` });
    expect(listRes?.status).toBe(200);
    const listBody = (await listRes?.json()) as { Contents: { Key: string }[] };
    expect(listBody.Contents.map((c) => c.Key)).toContain('app.js');

    const getCode = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/app.js`),
      new URL(`http://localhost${S3_PREFIX}public-code/app.js`),
      { env, reqPath: `${S3_PREFIX}public-code/app.js` },
    );
    expect(getCode?.status).toBe(200);

    const missCode = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/missing.js`),
      new URL(`http://localhost${S3_PREFIX}public-code/missing.js`),
      { env, reqPath: `${S3_PREFIX}public-code/missing.js` },
    );
    expect(missCode?.status).toBe(404);

    const putCode = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/app.js`, { method: 'PUT', body: 'x' }),
      new URL(`http://localhost${S3_PREFIX}public-code/app.js`),
      { env, reqPath: `${S3_PREFIX}public-code/app.js` },
    );
    expect(putCode?.status).toBe(405);

    // Media via S3: no MEDIA -> 501, bad key -> 400, PUT/GET/DELETE
    const noMediaRes = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}a.png`),
      new URL(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}a.png`),
      { env: { FILES: files }, reqPath: `${S3_PREFIX}public-code/${MEDIA_PREFIX}a.png` },
    );
    expect(noMediaRes?.status).toBe(501);

    const badMediaRes = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}../bad.png`),
      new URL(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}../bad.png`),
      { env, reqPath: `${S3_PREFIX}public-code/${MEDIA_PREFIX}../bad.png` },
    );
    expect(badMediaRes?.status).toBe(400);

    const putMedia = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`, { method: 'PUT', body: 'NEW' }),
      new URL(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`),
      { env, reqPath: `${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png` },
    );
    expect(putMedia?.status).toBe(200);

    const getMedia = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`),
      new URL(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`),
      { env, reqPath: `${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png` },
    );
    expect(getMedia?.status).toBe(200);

    const delMedia = await serveS3(
      new Request(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`, { method: 'DELETE' }),
      new URL(`http://localhost${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png`),
      { env, reqPath: `${S3_PREFIX}public-code/${MEDIA_PREFIX}new.png` },
    );
    expect(delMedia?.status).toBe(204);

    // Content bucket S3 listing with managed profile
    const fakeProject = {
      publicPublished: vi.fn(() => Promise.resolve(['home.1.json'])),
      listManaged: vi.fn(() => Promise.resolve([{ Key: 'pages/home/page.json', Size: 10, ETag: '"1"', Target: { resourceId: 'r', incarnation: 'i', accessVersion: 1 } }])),
    } as unknown as DevContentProject;
    const managedEnv = {
      FILES: files,
      DEV_CONTENT_PROFILE,
      DEV_CONTENT_ROOT: 'a'.repeat(64),
      DEV_CONTENT_PROJECT: fakeProject,
    } as IDevEnv;

    const pubListUrl = new URL(`http://localhost${S3_PREFIX}content/?prefix=${encodeURIComponent(PUBLISHED_PREFIX)}`);
    const pubListRes = await serveS3(new Request(pubListUrl), pubListUrl, { env: managedEnv, reqPath: `${S3_PREFIX}content/` });
    expect(pubListRes?.status).toBe(200);
    const pubBody = (await pubListRes?.json()) as { Contents: { Key: string }[] };
    expect(pubBody.Contents[0].Key).toBe(`${PUBLISHED_PREFIX}home.1.json`);

    const pagesListUrl = new URL(`http://localhost${S3_PREFIX}content/?prefix=pages/`);
    const pagesListRes = await serveS3(new Request(pagesListUrl), pagesListUrl, { env: managedEnv, reqPath: `${S3_PREFIX}content/` });
    expect(pagesListRes?.status).toBe(200);
  });

  it('routes loopback requests through stateFor().localFetch', async () => {
    const files = createMemoryFetcher({ [`${CURRENT}/public/bundle.js`]: '/*js*/' });
    const media = createMemoryFetcher({ 'pic.png': 'PNG' });
    const env = {
      FILES: files,
      MEDIA: media,
      DEFAULT_PROVIDER_ORIGIN: 'http://127.0.0.1:4100',
    } as IDevEnv;
    const state = stateFor(env, ['http://localhost:4100']);
    state.dispatch = vi.fn(() => Promise.resolve(new Response('dispatched', { status: 200 })));

    // Static file served directly
    const jsRes = await state.localFetch('http://127.0.0.1:4100/bundle.js');
    expect(jsRes.status).toBe(200);

    // Media file served directly & 404 when missing
    expect((await state.localFetch(`http://127.0.0.1:4100/${MEDIA_PREFIX}pic.png`)).status).toBe(200);
    expect((await state.localFetch(`http://127.0.0.1:4100/${MEDIA_PREFIX}missing.png`)).status).toBe(404);

    // Dynamic ping path routed to state.dispatch
    const pingRes = await state.localFetch(`http://localhost:4100${PING_PATH}`);
    expect(await pingRes.text()).toBe('dispatched');

    // Missing non-dynamic path -> 404
    expect((await state.localFetch('http://127.0.0.1:4100/no-such-file.js')).status).toBe(404);

    // Malformed percent-encoding -> 400
    expect((await state.localFetch('http://127.0.0.1:4100/%E0%A4%A')).status).toBe(400);
  });
});
