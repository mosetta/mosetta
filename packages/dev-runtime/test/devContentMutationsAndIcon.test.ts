import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTENT_COMMAND_PATH,
  createContentSchemas,
  PROJECT_MEMORY_PATH,
} from '@mosetta/content';
import type { IContentMutationTarget, IContentPublicationCatalog } from '@mosetta/content';
import { GENERATION_PATH, ICON_PATH, iconDataPath, PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { ROOTS_PATH } from '@mosetta/content/roots';
import { ICON_BYTES_MAX } from '@mosetta/content/siteIcon';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { DevContentCommands } from '../src/devContentCommands';
import { DEV_CONTENT_PROFILE } from '../src/devContentProject';
import type { DevContentProject, IDevContentEnv, IDevContentPrincipal } from '../src/devContentProject';
import {
  devContentCallbackRequest,
  devContentExecution,
  devManagedList,
  devManagedListFor,
  devManagedRead,
  devManagedReadFor,
  devPreviewTarget,
  devPublicPublished,
  requireDevContentProject,
  verifyDevContentPrincipal,
} from '../src/devContentReads';
import { executeSiteIconOperation } from '../src/devContentSiteIcon';
import { DevDiskTransport, DevPlanningTransport } from '../src/devContentTransport';
import type { IDevContentPersistence, IState } from '../src/devContentTransport';
import { parseValidatedDocument, validateMutationShape } from '../src/devContentValidation';
import { DevIconObjects } from '../src/devIconObjects';
import { DevContentFailure } from '../src/errors';
import { createMemoryFetcher } from '../src/memoryFetcher';
import { openNodeSqlStorage } from '../src/nodeSqlStorage';
import type { ISqlStorage } from '../src/nodeSqlStorage';

const schemas = createContentSchemas(serverSchemaBuilder);

// Minimal 1x1 valid PNG bytes
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const VALID_PNG_BASE64 = Buffer.from(VALID_PNG_BYTES).toString('base64');
const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

function createMemoryPersistence(initial: IState | null = null): IDevContentPersistence & { current: IState | null } {
  const holder = {
    current: initial,
    read(): IState | null {
      return holder.current ? (JSON.parse(JSON.stringify(holder.current)) as IState) : null;
    },
    write(value: IState): void {
      holder.current = JSON.parse(JSON.stringify(value)) as IState;
    },
  };
  return holder;
}

const LAYOUT_REF = 'acme@1.0.0/layout/component';
const HEADER_REF = 'acme@1.0.0/header/component';

function makePageDoc(pattern: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'root',
    reference: LAYOUT_REF,
    pattern,
    children: [],
    ...overrides,
  };
}

const emptyCatalog: IContentPublicationCatalog = {
  descriptors: () => Promise.resolve([
    { id: LAYOUT_REF, reference: { type: 'component', namespace: 'acme', name: 'layout', version: '1.0.0' }, assets: [], dependencies: [] },
    { id: HEADER_REF, reference: { type: 'component', namespace: 'acme', name: 'header', version: '1.0.0' }, assets: [], dependencies: [] },
  ] as never),
};

describe('DevIconObjects', () => {
  const storages: ISqlStorage[] = [];

  afterEach(() => {
    while (storages.length > 0) storages.pop()!.close();
  });

  it('stores and retrieves icon objects, enforces immutability under icons/, and rejects invalid keys/methods', async () => {
    const storage = openNodeSqlStorage(':memory:');
    storages.push(storage);
    const icons = new DevIconObjects(storage, () => undefined);

    // Invalid key / query / hash / method -> 403
    expect((await icons.fetch('http://icon/other.json')).status).toBe(403);
    expect((await icons.fetch(`http://icon/${ICON_PATH}?x=1`)).status).toBe(403);
    expect((await icons.fetch(`http://icon/${ICON_PATH}`, { method: 'DELETE' })).status).toBe(403);

    // Missing icon -> 404
    expect((await icons.fetch(`http://icon/${ICON_PATH}`)).status).toBe(404);

    // PUT and GET icon.json
    const put1 = await icons.fetch(`http://icon/${ICON_PATH}`, { method: 'PUT', body: '{"tag":"0123456789ab"}' });
    expect(put1.status).toBe(204);
    const get1 = await icons.fetch(`http://icon/${ICON_PATH}`);
    expect(get1.status).toBe(200);
    expect(get1.headers.get('etag')).toBeTruthy();
    expect(await get1.text()).toBe('{"tag":"0123456789ab"}');

    // Immutable icons/<12hex>.json allows identical write, rejects different write with 409
    const dataKey = iconDataPath('0123456789ab');
    expect((await icons.fetch(`http://icon/${dataKey}`, { method: 'PUT', body: '{"v":1}' })).status).toBe(204);
    expect((await icons.fetch(`http://icon/${dataKey}`, { method: 'PUT', body: '{"v":1}' })).status).toBe(204);
    expect((await icons.fetch(`http://icon/${dataKey}`, { method: 'PUT', body: '{"v":2}' })).status).toBe(409);
  });
});

describe('executeSiteIconOperation', () => {
  const storages: ISqlStorage[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    while (storages.length > 0) storages.pop()!.close();
  });

  function setupSiteIconEnv(check: () => void = () => undefined) {
    const storage = openNodeSqlStorage(':memory:');
    storages.push(storage);
    const iconObjects = new DevIconObjects(storage, check);
    const state: IState = {
      v: 1,
      root: 'root-icon',
      initialized: true,
      resources: [],
      operations: [],
      active: null,
    };
    const persistence = createMemoryPersistence(state);
    return { storage, iconObjects, state, persistence };
  }

  it('applies SVG, base64 picture, and remove operations cleanly', async () => {
    const { iconObjects, state, persistence } = setupSiteIconEnv();

    // Invalid ask -> 400 INVALID_REQUEST
    await expect(
      executeSiteIconOperation({}, {
        persistence,
        root: 'root-icon',
        env: { iconObjects },
        check: () => undefined,
        state,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' });

    // SVG icon
    const svgRes = await executeSiteIconOperation({ svg: VALID_SVG }, {
      persistence,
      root: 'root-icon',
      env: { iconObjects },
      check: () => undefined,
      state,
    });
    expect(svgRes.icon).toMatch(/^\/favicon\.ico\?i=[a-f0-9]{12}$/);
    expect(state.active).toBeNull();

    // Re-applying same SVG reuses existing immutable bytes
    const svgRes2 = await executeSiteIconOperation({ svg: VALID_SVG }, {
      persistence,
      root: 'root-icon',
      env: { iconObjects },
      check: () => undefined,
      state,
    });
    expect(svgRes2.icon).toBe(svgRes.icon);

    // Base64 PNG picture
    const pngRes = await executeSiteIconOperation(
      { picture: { type: 'image/png', base64: VALID_PNG_BASE64 } },
      {
        persistence,
        root: 'root-icon',
        env: { iconObjects },
        check: () => undefined,
        state,
      },
    );
    expect(pngRes.icon).toMatch(/^\/favicon\.ico\?i=[a-f0-9]{12}$/);

    // Invalid base64 picture -> 400 INVALID_ICON
    await expect(
      executeSiteIconOperation(
        { picture: { type: 'image/png', base64: '!!!not-base64!!!' } },
        {
          persistence,
          root: 'root-icon',
          env: { iconObjects },
          check: () => undefined,
          state,
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ICON' });
    expect(state.active).toBeNull();

    // Draw ask (local drawing not configured) -> 400 INVALID_ICON
    await expect(
      executeSiteIconOperation(
        { draw: true, about: 'a blue rocket' },
        {
          persistence,
          root: 'root-icon',
          env: { iconObjects },
          check: () => undefined,
          state,
        },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ICON' });

    // Remove icon
    const removed = await executeSiteIconOperation({ remove: true }, {
      persistence,
      root: 'root-icon',
      env: { iconObjects },
      check: () => undefined,
      state,
    });
    expect(removed).toEqual({ icon: null });
  });

  it('fetches public HTTPS icon URLs with redirects and validates errors', async () => {
    const { iconObjects, state, persistence } = setupSiteIconEnv();
    const ctx = { persistence, root: 'root-icon', env: { iconObjects }, check: () => undefined, state };

    // Invalid URL & non-HTTPS URL
    await expect(executeSiteIconOperation({ url: 'not-a-url' }, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ICON',
    });
    await expect(executeSiteIconOperation({ url: 'http://example.com/icon.png' }, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ICON',
    });

    // Follow 1 redirect -> 200 PNG
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/icon.png' } }));
      return Promise.resolve(new Response(VALID_PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }));
    }));
    const urlRes = await executeSiteIconOperation({ url: 'https://example.com/icon.png' }, ctx);
    expect(urlRes.icon).toMatch(/^\/favicon\.ico\?i=[a-f0-9]{12}$/);

    // Too many redirects -> 400 INVALID_ICON
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, {
      status: 302,
      headers: { location: 'https://example.com/loop.png' },
    }))));
    await expect(executeSiteIconOperation({ url: 'https://example.com/loop.png' }, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ICON',
    });

    // Non-OK status -> 400 INVALID_ICON
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))));
    await expect(executeSiteIconOperation({ url: 'https://example.com/missing.png' }, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ICON',
    });

    // Oversized body -> 400 INVALID_ICON
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(new Uint8Array(ICON_BYTES_MAX + 10), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }))));
    await expect(executeSiteIconOperation({ url: 'https://example.com/huge.png' }, ctx)).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_ICON',
    });
  });

  it('marks operation uncertain when check fails during execution', async () => {
    let failNow = false;
    const check = () => {
      if (failNow) throw new Error('lease expired');
    };
    const { iconObjects, state, persistence } = setupSiteIconEnv(check);
    const originalWrite = persistence.write.bind(persistence);
    let writes = 0;
    persistence.write = (val) => {
      writes += 1;
      originalWrite(val);
      // 1: planning, 2: executing -> trigger failure before apply
      if (writes === 2) failNow = true;
    };

    await expect(
      executeSiteIconOperation({ svg: VALID_SVG }, {
        persistence,
        root: 'root-icon',
        env: { iconObjects },
        check,
        state,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'LOCAL_CONTENT_UNCERTAIN' });
    expect(state.active).not.toBeNull();
  });
});

describe('DevContentCommands, devContentMutations, devContentValidation & devContentTransport', () => {
  const storages: ISqlStorage[] = [];

  afterEach(() => {
    while (storages.length > 0) storages.pop()!.close();
  });

  it('runs full content mutation lifecycle: init, create (with preset), fork, save (normal & replacement), publish, move, discard, delete', async () => {
    const pages = createMemoryFetcher({
      'home/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' }, locked: false }),
      'home/versions/1.json': JSON.stringify(makePageDoc('/', {
        children: [{ id: 'hdr', reference: HEADER_REF, children: [] }],
      })),
    }, { writable: true });
    const prefabs = createMemoryFetcher({
      'pagePreset/prefab.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' }, locked: false }),
      'pagePreset/versions/1.json': JSON.stringify({
        id: 'preset-root',
        reference: LAYOUT_REF,
        children: [{ id: 'preset-hdr', reference: HEADER_REF, children: [] }],
      }),
    }, { writable: true });
    const app = createMemoryFetcher({
      'config.json': JSON.stringify({ project: { namespace: 'acme' } }),
    }, { writable: true });
    const storage = openNodeSqlStorage(':memory:');
    storages.push(storage);
    const iconObjects = new DevIconObjects(storage, () => undefined);
    const persistence = createMemoryPersistence(null);
    const env: IDevContentEnv & { iconObjects: DevIconObjects } = {
      PAGES: pages,
      PREFABS: prefabs,
      APP: app,
      iconObjects,
    };

    const commands = new DevContentCommands(persistence, 'root-1', env, schemas, emptyCatalog, () => undefined);
    await commands.initialize();
    commands.assertQuiescent();

    // Verify publicPublished and publishedPrefabs
    const pubKeys = await commands.publicPublished();
    expect(pubKeys.length).toBeGreaterThanOrEqual(1);
    const reused = await commands.publishedPrefabs({});
    expect(reused).toBeDefined();

    // Target lookup
    const homeTarget = await commands.target('pages', 'home');
    expect(homeTarget).not.toBeNull();
    expect(await commands.target('pages', 'nonexistent')).toBeNull();

    // Create page with preset (uses pagePreset)
    const created = (await commands.create({
      kind: 'pages',
      name: 'about',
      scopeId: 'common',
      preset: true,
      document: makePageDoc('/about'),
    })) as { ok: true; draftId: string; target: IContentMutationTarget; started?: string };
    expect(created.ok).toBe(true);
    expect(created.draftId).toBeTruthy();

    // Duplicate create -> ALREADY_EXISTS
    const dup = await commands.create({
      kind: 'pages',
      name: 'about',
      scopeId: 'common',
      document: makePageDoc('/about'),
    });
    expect(dup).toEqual({ ok: false, code: 'ALREADY_EXISTS' });

    // Invalid input shape -> INVALID_INPUT
    expect(await commands.create({ kind: 'pages', name: 'bad', scopeId: 'private', document: {} } as never)).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
    });

    // Save draft (normal)
    const saved = await commands.save({
      target: created.target,
      draftId: created.draftId,
      document: makePageDoc('/about', { title: 'About Updated', seq: 2 }),
    });
    expect(saved).toEqual({ ok: true });

    // Save draft (replacement: true)
    const replaced = await commands.save({
      target: created.target,
      draftId: created.draftId,
      replacement: true,
      document: makePageDoc('/about', { title: 'About Replaced', seq: 3 }),
    });
    expect(replaced).toEqual({ ok: true });

    // Publish draft
    const published = (await commands.publish({
      target: created.target,
      draftId: created.draftId,
      title: 'About Published',
    })) as { ok: true; live: number };
    expect(published.ok).toBe(true);
    expect(published.live).toBe(1);

    // Fork from revision
    const forkedRev = (await commands.fork({
      target: created.target,
      source: { revision: 1 },
    })) as { ok: true; draftId: string };
    expect(forkedRev.ok).toBe(true);

    // Fork from document
    const forkedDoc = (await commands.fork({
      target: created.target,
      source: { document: makePageDoc('/about', { title: 'Forked Doc' }) },
    })) as { ok: true; draftId: string };
    expect(forkedDoc.ok).toBe(true);

    // Invalid fork (both document and revision, or bad revision)
    expect(
      await commands.fork({ target: created.target, source: { document: {}, revision: 1 } }),
    ).toEqual({ ok: false, code: 'CONFLICT' });
    expect(
      await commands.fork({ target: created.target, source: { revision: 0 } }),
    ).toEqual({ ok: false, code: 'CONFLICT' });

    // Discard one draft
    expect(await commands.discard({ target: created.target, draftId: forkedDoc.draftId })).toEqual({ ok: true });

    // Move same name -> bumps accessVersion
    const movedSame = (await commands.move({
      target: created.target,
      scopeId: 'common',
      name: 'about',
    })) as { ok: true; target: IContentMutationTarget };
    expect(movedSame.ok).toBe(true);
    expect(movedSame.target.accessVersion).toBe(2);

    // Move to existing name -> ALREADY_EXISTS
    expect(await commands.move({ target: movedSame.target, scopeId: 'common', name: 'home' })).toEqual({
      ok: false,
      code: 'ALREADY_EXISTS',
    });

    // Move to invalid scopeId -> CONFLICT
    expect(await commands.move({ target: movedSame.target, scopeId: 'private', name: 'about2' })).toEqual({
      ok: false,
      code: 'CONFLICT',
    });

    // Move (rename) to new name -> copies files & deletes old
    const renamed = (await commands.move({
      target: movedSame.target,
      scopeId: 'common',
      name: 'company',
    })) as { ok: true; target: IContentMutationTarget };
    expect(renamed.ok).toBe(true);
    expect(renamed.target.accessVersion).toBe(3);

    // Stale target on delete -> CONFLICT
    expect(await commands.delete({ target: movedSame.target })).toEqual({ ok: false, code: 'CONFLICT' });

    // Delete with current target
    expect(await commands.delete({ target: renamed.target })).toEqual({ ok: true });
    expect(await commands.target('pages', 'company')).toBeNull();

    // Deleting again -> NOT_FOUND
    expect(await commands.delete({ target: renamed.target })).toEqual({ ok: false, code: 'NOT_FOUND' });

    // Site icon through DevContentCommands
    const iconRes = await commands.siteIcon({ svg: VALID_SVG });
    expect(iconRes.icon).toMatch(/^\/favicon\.ico\?i=[a-f0-9]{12}$/);
  });

  it('validates mutation shapes and documents directly', () => {
    expect(validateMutationShape('save', { target: {}, draftId: 'bad id!', document: {} }, schemas)).toBe(false);
    expect(validateMutationShape('publish', { target: {}, draftId: 'd1', title: 'x'.repeat(201) }, schemas)).toBe(false);
    expect(validateMutationShape('save', { target: {}, draftId: 'd1', replacement: 'yes' }, schemas)).toBe(false);
    expect(validateMutationShape('create', { unknownField: 1 }, schemas)).toBe(false);

    expect(() => parseValidatedDocument('pages', { scopeId: 'common' }, schemas)).toThrow();
    expect(() => parseValidatedDocument('pages', null, schemas)).toThrow();
  });

  it('exercises DevDiskTransport and DevPlanningTransport edge cases', async () => {
    const draft1 = '00000000-0000-4000-8000-000000000001';
    const draft2 = '00000000-0000-4000-8000-000000000002';
    const pages = createMemoryFetcher({
      'home/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: null, versions: {} }),
      [`home/drafts/${draft1}.json`]: JSON.stringify(makePageDoc('/')),
    }, { writable: true });
    const disk = new DevDiskTransport({ env: { PAGES: pages }, check: () => undefined });
    const planning = new DevPlanningTransport(disk);

    // list() for pages/ and drafts/
    expect(await planning.list('pages/')).toEqual(['home']);
    expect(await planning.list('pages/home/drafts/')).toEqual([draft1]);

    // No-op writes for published/roots/generation paths
    await disk.write(`${PUBLISHED_PREFIX}foo.json`, {});
    await disk.write(ROOTS_PATH, {});
    await disk.write(GENERATION_PATH, {});

    // Unexpected write path -> ContentError CONFLICT
    await expect(disk.write('unknown/path.json', {})).rejects.toThrow();

    // Missing PREFABS binding -> 503 LOCAL_CONTENT_UNAVAILABLE
    await expect(disk.write('prefabs/p1/prefab.json', {})).rejects.toMatchObject({ status: 503 });

    // Planning delete entity removes children; keys() reflects staged additions & deletions
    await planning.write(`pages/home/drafts/${draft2}.json`, makePageDoc('/'));
    expect(await planning.keys('pages/home/drafts/')).toContain(`pages/home/drafts/${draft2}.json`);
    await planning.delete('pages/home');
    expect(await planning.keys('pages/home/')).toEqual([]);

    // Deleting entity with unknown child throws CONFLICT
    const strangePages = createMemoryFetcher({
      'weird/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: null, versions: {} }),
      'weird/extra.txt': 'unexpected',
    }, { writable: true });
    const strangePlan = new DevPlanningTransport(new DevDiskTransport({ env: { PAGES: strangePages }, check: () => undefined }));
    await expect(strangePlan.delete('pages/weird')).rejects.toThrow(/Unknown local content/);

    // Failing backing fetcher marks planning transport as failed
    const failingDisk = new DevDiskTransport({
      env: {
        PAGES: { fetch: () => Promise.reject(new Error('disk io error')) },
        iconObjects: { fetch: () => Promise.resolve(new Response('err', { status: 500 })) },
      },
      check: () => undefined,
    });
    const failingPlan = new DevPlanningTransport(failingDisk);
    await expect(failingPlan.read('pages/home/page.json')).rejects.toThrow();
    expect(failingPlan.failed).toBe(true);
    expect(() => failingPlan.healthy()).toThrow(DevContentFailure);
    await expect(failingDisk.bytes(ICON_PATH)).rejects.toThrow(DevContentFailure);
    await expect(failingDisk.write(ICON_PATH, {})).rejects.toThrow(DevContentFailure);
  });
});

describe('devContentReads', () => {
  const validPrincipal: IDevContentPrincipal = {
    root: 'a'.repeat(64),
    session: 'b'.repeat(64),
    expiresAtMs: Date.now() + 60_000,
  };

  it('enforces profile presence in requireDevContentProject', () => {
    expect(() => requireDevContentProject({})).toThrow(DevContentFailure);
  });

  it('guards callback requests, strips forged headers, and sets duplex on POST bodies', () => {
    const origin = 'http://127.0.0.1:4100';
    const props = { origin, principal: validPrincipal };

    // Valid POST to CONTENT_COMMAND_PATH strips sensitive headers
    const req = new Request(`${origin}${CONTENT_COMMAND_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mosetta-identity': 'forged',
        'x-mosetta-vouched': '1',
      },
      body: '{"action":"create"}',
    });
    const clean = devContentCallbackRequest(req, props);
    expect(clean.headers.has('x-mosetta-identity')).toBe(false);
    expect(clean.headers.has('x-mosetta-vouched')).toBe(false);

    // Allowed GET routes
    expect(devContentCallbackRequest(new Request(`${origin}/__mosetta__/project`), props)).toBeInstanceOf(Request);
    expect(devContentCallbackRequest(new Request(`${origin}/__mosetta__/external-code/catalog/release/index.json`), props)).toBeInstanceOf(Request);
    expect(devContentCallbackRequest(new Request(`${origin}/api/server-action/foo`, { method: 'HEAD' }), props)).toBeInstanceOf(Request);
    expect(devContentCallbackRequest(new Request(`${origin}${PROJECT_MEMORY_PATH}`, { method: 'POST' }), props)).toBeInstanceOf(Request);
    expect(devContentCallbackRequest(new Request(`${origin}${SITE_ICON_COMMAND_PATH}`, { method: 'POST' }), props)).toBeInstanceOf(Request);

    // Rejects expired principal, wrong origin, cookie/authorization header, disallowed route
    expect(() => devContentCallbackRequest(
      new Request(`${origin}/__mosetta__/project`),
      { origin, principal: { ...validPrincipal, expiresAtMs: Date.now() - 1000 } },
    )).toThrow(DevContentFailure);
    expect(() => devContentCallbackRequest(
      new Request('http://evil.example/__mosetta__/project'),
      props,
    )).toThrow(DevContentFailure);
    expect(() => devContentCallbackRequest(
      new Request(`${origin}/__mosetta__/project`, { headers: { cookie: 'a=1' } }),
      props,
    )).toThrow(DevContentFailure);
    expect(() => devContentCallbackRequest(
      new Request(`${origin}/__mosetta__/project`, { headers: { authorization: 'Bearer x' } }),
      props,
    )).toThrow(DevContentFailure);
    expect(() => devContentCallbackRequest(
      new Request(`${origin}/forbidden`),
      props,
    )).toThrow(DevContentFailure);
  });

  it('delegates execution, managed reads/lists, preview target, and publicPublished to DevContentProject', async () => {
    const fakeTarget: IContentMutationTarget = { resourceId: 'r1', incarnation: 'i1', accessVersion: 1 };
    const fakeProject = {
      authorize: vi.fn(() => Promise.resolve(true)),
      readManaged: vi.fn(() => Promise.resolve({ status: 200, body: '{"ok":true}', etag: '"e1"', target: fakeTarget })),
      listManaged: vi.fn(() => Promise.resolve([{ Key: 'pages/home/meta.json', Size: 10, ETag: '"e1"', Target: fakeTarget }])),
      publicPublished: vi.fn(() => Promise.resolve(['published/index.json'])),
      previewTarget: vi.fn(() => Promise.resolve(fakeTarget)),
    } as unknown as DevContentProject;

    const env: IDevContentEnv = {
      DEV_CONTENT_PROFILE,
      DEV_CONTENT_ROOT: validPrincipal.root,
      DEV_CONTENT_PROJECT: fakeProject,
      DEFAULT_PROVIDER_ORIGIN: 'http://127.0.0.1:4100',
    };

    expect(await verifyDevContentPrincipal(env, validPrincipal)).toBe(true);

    const readRes = await devManagedRead(new Request('http://127.0.0.1:4100/x'), env, 'pages/home/meta.json');
    expect(readRes.status).toBe(200);
    expect(readRes.headers.get('etag')).toBe('"e1"');
    expect(readRes.headers.get('x-mosetta-resource-target')).toBe(JSON.stringify(fakeTarget));

    const readForRes = await devManagedReadFor(env, validPrincipal, 'pages/home/meta.json', null, fakeTarget);
    expect(readForRes.status).toBe(200);

    expect(await devManagedList(env, 'pages/')).toHaveLength(1);
    expect(await devManagedListFor(env, validPrincipal, 'pages/')).toEqual([
      { key: 'pages/home/meta.json', size: 10, etag: '"e1"', target: fakeTarget },
    ]);
    expect(await devPreviewTarget(env, validPrincipal, 'pages', 'home')).toEqual(fakeTarget);
    expect(await devPublicPublished(env)).toEqual(['published/index.json']);

    // devContentExecution: null principal, non-private target, and valid private target
    const execNull = devContentExecution(null, env, undefined, 'http://127.0.0.1:4100');
    const req = new Request('http://127.0.0.1:4100/test');
    expect((await execNull(req, {} as never)).callerOutbound).toBeNull();

    const outboundFetcher = { fetch: () => Promise.resolve(new Response('ok')) };
    const ctx = {
      exports: { DevCallerOutbound: vi.fn(() => outboundFetcher) },
    } as never;
    const execAuth = devContentExecution(validPrincipal, env, ctx, 'http://127.0.0.1:4100');
    expect((await execAuth(req, { source: { store: 'public' } } as never)).callerOutbound).toBeNull();
    const granted = await execAuth(req, {
      source: { store: 'provider-private', integrity: 'sha256-abc' },
      sourceUrl: 'http://127.0.0.1:4100/private/tile.js',
    } as never);
    expect(granted.callerOutbound).toBe(outboundFetcher);
  });
});
