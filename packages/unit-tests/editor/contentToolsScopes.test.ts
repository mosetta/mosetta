import { ADMIN_API_TOKEN } from '../../server-action/src/admin';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { threeTierResponseFor } from '../catalogFixture';
import { createTestDi, overrideValue, useTestDiCleanup } from '../../testing/src/testing';
import { ContentRepository, CONTENT_REPOSITORY_TOKEN } from '../../content/src/repository';
import { CONTENT_MUTATIONS_TOKEN, HostContentMutations } from '../../content/src/content';
import { scopeContentFixture } from './contentToolsScopesFixture';
import { CONTENT_TRANSPORT_TOKEN } from '../../content/src/transport';
import type { IContentTransport } from '../../content/src/transport';
import { CALLER_TOKEN, HostContextCodec } from '../../server-action/src/core/core';
import type { ICaller, ISiteOfCall } from '../../server-action/src/core/core';
import { DATABASE_TOKEN, REQUEST_TOKEN, TILE_HOSTS_TOKEN } from '../../server-action/src/server/server';
import { __createSyntheticServerActionToken } from '../../server-action/src/internal';
import { ProjectAccess } from '../../server-action/src/access/access';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { handleScopes } from '../../host-platform/src/host-platform';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { CONTENT_TOOLS } from '../../../node_modules/@mosetta/editor/tiles/content/contentTools';
import { CATALOG_TOKEN, CatalogService } from '../../../node_modules/@mosetta/editor/tiles/content/contentBase';

const ROOT = 'shop@1.0.0/page';
type TArgs = Record<string, unknown>;

useTestDiCleanup(afterEach);
afterEach(() => vi.unstubAllGlobals());

function memoryContent() {
  const objects = new Map<string, unknown>();
  const transport: IContentTransport = {
    read: (path) => Promise.resolve(objects.get(path) ?? null),
    write: (path, value) => {
      objects.set(path, value); return Promise.resolve();
    },
    delete: (path) => {
      objects.delete(path); return Promise.resolve();
    },
    list: (prefix) => Promise.resolve([...new Set([...objects.keys()].filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length).split('/')[0].replace(/\.json$/, '')))]),
    keys: (prefix) => Promise.resolve([...objects.keys()].filter((key) => key.startsWith(prefix))),
  };
  return { content: new ContentRepository(transport), transport };
}

function actions(caller: ICaller, request: Request, site?: ISiteOfCall, backend?: Awaited<ReturnType<typeof scopeContentFixture>>) {
  const { content, transport } = backend ?? memoryContent();
  const callback = backend?.site(request, site) ?? site ?? HostContextCodec.siteOfRequest(request);
  const catalog = new CatalogService([]);
  vi.spyOn(catalog, 'entries').mockResolvedValue([{ id: ROOT, reference: { namespace: 'shop', type: 'component', name: 'page', version: '1.0.0' }, isRoot: true, hasEditor: false }]);
  const testDi = createTestDi({
    services: CONTENT_TOOLS,
    overrides: [
      overrideValue(CONTENT_REPOSITORY_TOKEN, content),
      overrideValue(CONTENT_TRANSPORT_TOKEN, transport),
      overrideValue(CATALOG_TOKEN, catalog),
      overrideValue(REQUEST_TOKEN, request),
      overrideValue(CALLER_TOKEN, caller),
      overrideValue(DATABASE_TOKEN, {} as never),
      overrideValue(ADMIN_API_TOKEN, callback),
      ...(backend ? [overrideValue(CONTENT_MUTATIONS_TOKEN, new HostContentMutations(callback))] : []),
    ],
  });
  const action = (name: string) => testDi.get(__createSyntheticServerActionToken<TArgs, TArgs>(name));
  const call = async (name: string, input: TArgs) => {
    const found = action(name);
    const parsed = found.createSchema({ builder: z }).parse(input);
    const permitted = await found.authorize({ caller, request, input: parsed, block: null });
    expect(permitted).toBe(true);
    return found.action({ input: parsed, block: null });
  };
  return { action, call, content, transport };
}

describe('the embedded assistant\'s scope contract', () => {
  it('discovers scopes through the declared private site port for a participant without content.read', async () => {
    const registry = new MemoryRegistry();
    const owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
    const editor = await registry.signIn({ issuer: 'test', subject: 'author', login: 'Author' });
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'scope-tools', owner });
    if (!made.ok) throw new Error(`Could not create scope tool project: ${made.code}`);
    const project = made.project.id;
    const blog = await registry.createScope(project, { title: 'Blog' });
    const scopeId = blog.ok ? blog.scope.id : '';
    const allowances = ['content.edit', 'content.publish'].map((permission) => ({ permission, scopeId }));
    let revision = (await registry.roleState(project))!.revision;
    expect((await registry.changeRoles(project, revision, { userId: owner.id }, { do: 'define', role: {
      projectId: project, id: 'author', title: 'Author', includes: [], allowances,
    } }, SITE_PERMISSIONS)).ok).toBe(true);
    revision = (await registry.roleState(project))!.revision;
    expect((await registry.changeRoles(project, revision, { userId: owner.id }, { do: 'assign', userId: editor.id, roleId: 'author' }, SITE_PERMISSIONS)).ok).toBe(true);
    let ceiling: { projectId: string; permission: string; scopeId: string }[] | undefined;
    const reach = vi.fn(async (path: string) => {
      if (path === '/__mosetta__/project') return Response.json({ capabilities: { scopes: '/host/resource-scopes' } });
      expect(path).toBe('/host/resource-scopes');
      return handleScopes(new Request(`https://site.test${path}`), {
        state: () => registry.roleState(project), scopes: () => registry.scopes(project), permissions: () => Promise.resolve(SITE_PERMISSIONS),
        change: () => Promise.reject(new Error('discovery cannot mutate scopes')),
      }, { userId: editor.id, ...(ceiling === undefined ? {} : { ceiling }) });
    });
    const globalFetch = vi.fn(() => Promise.reject(new Error('use the private site port')));
    vi.stubGlobal('fetch', globalFetch);
    const site: ISiteOfCall = { origin: 'https://site.test', code: null, fetch: reach };
    const caller: ICaller = { id: editor.id, may: allowances.map((one) => ({ projectId: project, ...one })) };
    const { action, call } = actions(caller, new Request('https://site.test/api/server-action/content/toolListScopes'), site);
    const list = await call('toolListScopes', {});
    expect(list).toMatchObject({ ok: true, create: false, scopes: [{ id: 'common', manage: false }, { id: scopeId, manage: false }] });
    expect(reach.mock.calls.map(([path]) => path)).toEqual(['/__mosetta__/project', '/host/resource-scopes']);
    expect(globalFetch).not.toHaveBeenCalled();
    ceiling = [];
    expect(await call('toolListScopes', {})).toMatchObject({ ok: false, code: 'SCOPES', message: expect.stringContaining('403') });
    expect(action('toolListScopes').authorize({ caller: null, request: new Request('https://site.test'), input: {}, block: null })).toBe(false);
  });

  it.each([null, '//elsewhere.example/scopes', 'https://elsewhere.example/scopes'])('does not guess a scope door when the host capability is unavailable (%s)', async (scopes) => {
    const reach = vi.fn(() => Promise.resolve(Response.json({ capabilities: { scopes } })));
    const site: ISiteOfCall = { origin: 'https://site.test', code: null, fetch: reach };
    const { call } = actions({ id: 'author' }, new Request('https://site.test'), site);
    expect(await call('toolListScopes', {})).toMatchObject({ ok: false, code: 'SCOPES', message: 'This host does not provide resource scopes.' });
    expect(reach).toHaveBeenCalledTimes(1);
  });

  it('requires explicit creation scopes, persists them, and never derives ownership from an opened URL', async () => {
    const outbound = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
    vi.stubGlobal('fetch', outbound);
    const backend = await scopeContentFixture(['content.edit']);
    const { projectId, blog, caller } = backend;
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench/pages/home?scope=common'), { projectId, scopeIds: ['common', blog] });
    const { action, call } = actions(caller, request, undefined, backend);
    for (const name of ['toolCreatePage', 'toolCreatePrefab']) {
      const schema = action(name).createSchema({ builder: z });
      expect(schema.safeParse({ name: 'newPage', route: '/new', children: [] }).success).toBe(false);
    }
    expect(backend.commands).toEqual([]);
    expect(backend.writes).toEqual([]);
    expect(outbound).not.toHaveBeenCalled();
    await expect(call('toolCreatePage', { scopeId: 'common', name: 'deniedPage', route: '/denied', root: ROOT })).rejects.toMatchObject({ status: 403, code: 'CONTENT_COMMAND_REFUSED' });
    await expect(call('toolCreatePrefab', { scopeId: 'common', name: 'deniedPrefab', children: [] })).rejects.toMatchObject({ status: 403, code: 'CONTENT_COMMAND_REFUSED' });
    expect(backend.commandStatuses).toEqual([403, 403]);
    expect(backend.writes).toEqual([]);
    expect(await backend.ownership.lookup(projectId, 'pages', 'pages/deniedPage')).toBeNull();
    expect(await backend.ownership.lookup(projectId, 'prefabs', 'prefabs/deniedPrefab')).toBeNull();
    expect(await call('toolCreatePage', { scopeId: blog, name: 'about', route: '/about', root: ROOT })).toMatchObject({ ok: true, scopeId: blog });
    expect(await call('toolCreatePrefab', { scopeId: blog, name: 'contact', children: [] })).toMatchObject({ ok: true, scopeId: blog });
    expect((await backend.manifests.readEntity(projectId, 'pages', 'about'))?.meta).toMatchObject({ scopeId: blog, accessVersion: 1 });
    expect((await backend.manifests.readEntity(projectId, 'prefabs', 'contact'))?.meta).toMatchObject({ scopeId: blog, accessVersion: 1 });
    expect(await backend.ownership.lookup(projectId, 'pages', 'pages/about')).toMatchObject({ scopeId: blog, state: 'live' });
    expect(await backend.ownership.lookup(projectId, 'prefabs', 'prefabs/contact')).toMatchObject({ scopeId: blog, state: 'live' });
    expect(backend.commands).toHaveLength(4);
    expect(outbound).not.toHaveBeenCalled();
  });

  it('uses the private site callback for preview and upload doors without copying request credentials', async () => {
    const globalFetch = vi.fn(() => Promise.reject(new Error('host doors require the private callback')));
    vi.stubGlobal('fetch', globalFetch);
    const backend = await scopeContentFixture(['content.edit', 'content.read']);
    const { projectId, blog, caller } = backend;
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench', {
      headers: { authorization: 'Bearer parent-stays-at-host', cookie: 'private-cookie=stays-at-host' },
    }), { projectId, scopeIds: ['common', blog] });
    const reach = vi.fn(async (target: Request) => {
      expect(target.headers.has('authorization')).toBe(false);
      expect(target.headers.has('cookie')).toBe(false);
      expect(target.method).toBe('POST');
      const input = await target.json() as TArgs;
      if (new URL(target.url).pathname === '/__mosetta__/preview/share') {
        expect(input).toMatchObject({ previewToken: expect.stringMatching(/^about\.[A-Za-z0-9-]+$/), path: '/about', hours: 24 });
        return Response.json({ url: 'https://site.test/about?previewGrant=host-created' });
      }
      expect(new URL(target.url).pathname).toBe('/__mosetta__/media/upload');
      expect(input).toEqual({ scopeId: blog, name: 'cover.png', type: 'image/png', size: 5, sha256: 'a'.repeat(64) });
      return Response.json({ upload: { method: 'PUT', url: 'https://staging.test/object', headers: {} } });
    });
    const { call } = actions(caller, request, HostContextCodec.siteOfRequest(request, { fetch: reach }), backend);
    const created = await call('toolCreatePage', { scopeId: blog, name: 'about', route: '/about', root: ROOT });
    expect(created).toMatchObject({ ok: true, scopeId: blog, target: { accessVersion: 1 } });
    expect(await call('toolSharePreview', { name: 'about', draftId: created.draftId })).toMatchObject({ ok: true, url: 'https://site.test/about?previewGrant=host-created' });
    expect(await call('toolMediaUploadUrl', { scopeId: blog, name: 'cover.png', type: 'image/png', size: 5, sha256: 'a'.repeat(64) }))
      .toMatchObject({ ok: true, upload: { url: 'https://staging.test/object' } });
    expect(reach).toHaveBeenCalledTimes(2);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('filters lists by saved scope while retaining the caller\'s independent read permissions', async () => {
    const backend = await scopeContentFixture(['content.read']);
    const { projectId, blog, caller } = backend;
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench?scope=common'), { projectId, scopeIds: ['common', blog] });
    const { call } = actions(caller, request, undefined, backend);
    const page = { id: 'post', reference: ROOT, pattern: '/post', children: [] };
    await backend.seed('pages', 'post', blog, page);
    await backend.seed('pages', 'home', 'common', { ...page, id: 'home', pattern: '/' });
    await backend.seed('prefabs', 'footer', blog, { root: { id: 'footer', reference: ROOT, children: [] } }, 'unit');
    expect(await call('toolListPages', {})).toMatchObject({ ok: true, pages: [{ name: 'post', scopeId: blog }] });
    expect(await call('toolListPages', { scopeId: 'common' })).toEqual({ ok: true, pages: [] });
    expect(await call('toolListPages', { kind: 'prefabs', scopeId: blog })).toMatchObject({ ok: true, pages: [{ name: 'footer', scopeId: blog }] });
  });

  it('invokes toolListBlocks and toolDescribeBlock via DiContainer and CatalogService for scoped and nested tiles', async () => {
    const modules = [
      {
        id: '@acme/ui@1.0.0/forms/card/component',
        reference: { namespace: '@acme/ui', type: 'component', name: 'forms/card', version: '1.0.0' },
        hasEditor: true,
        settings: { type: 'object', description: 'Nested form card', properties: { heading: { type: 'string' } } },
      },
      {
        id: '@acme/ui@1.0.0/card/styles/component',
        reference: { namespace: '@acme/ui', type: 'component', name: 'card/styles', version: '1.0.0' },
        hasEditor: false,
        settings: { type: 'object', description: 'Facet-named nested tile', properties: { tone: { type: 'string' } } },
      },
    ];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(threeTierResponseFor(url.pathname.replace(/^\/projects\/acme\//, ''), modules));
    }));
    const { content, transport } = memoryContent();
    const request = ProjectAccess.withContext(
      new Request('https://site.test/api/server-action/content/toolListBlocks'),
      { projectId: 'p1', scopeIds: ['common'] },
    );
    const testDi = createTestDi({
      services: [...CONTENT_TOOLS, CatalogService],
      overrides: [
        overrideValue(TILE_HOSTS_TOKEN, [{ key: 'acme', palettes: ['@acme/ui'], publicBase: 'https://cdn.test/projects/acme/' }]),
        overrideValue(CONTENT_REPOSITORY_TOKEN, content),
        overrideValue(CONTENT_TRANSPORT_TOKEN, transport),
        overrideValue(REQUEST_TOKEN, request),
        overrideValue(CALLER_TOKEN, { id: 'editor-1', may: [{ projectId: 'p1', permission: 'content.read', scopeId: 'common' }] }),
        overrideValue(DATABASE_TOKEN, {} as never),
        overrideValue(ADMIN_API_TOKEN, HostContextCodec.siteOfRequest(request)),
      ],
    });

    const invoke = async (name: string, input: TArgs) => {
      const found = testDi.get(__createSyntheticServerActionToken<TArgs, TArgs>(name));
      const parsed = found.createSchema({ builder: z }).parse(input);
      expect(await found.authorize({ caller: { id: 'editor-1', may: [{ projectId: 'p1', permission: 'content.read', scopeId: 'common' }] }, request, input: parsed, block: null })).toBe(true);
      return found.action({ input: parsed, block: null });
    };

    const listed = await invoke('toolListBlocks', {}) as { blocks: { reference: string; palette: string; name: string }[] };
    expect(listed.blocks).toEqual([
      { reference: '@acme/ui@1.0.0/card/styles/component', palette: '@acme/ui', name: 'card/styles', about: 'Facet-named nested tile' },
      { reference: '@acme/ui@1.0.0/forms/card/component', palette: '@acme/ui', name: 'forms/card', about: 'Nested form card' },
    ]);

    expect(await invoke('toolDescribeBlock', { reference: '@acme/ui/forms/card' })).toMatchObject({
      reference: '@acme/ui@1.0.0/forms/card/component',
      settings: { type: 'object', properties: { heading: { type: 'string' } } },
    });
    expect(await invoke('toolDescribeBlock', { reference: '@acme/ui/card/styles' })).toMatchObject({
      reference: '@acme/ui@1.0.0/card/styles/component',
      settings: { type: 'object', properties: { tone: { type: 'string' } } },
    });
    expect(await invoke('toolDescribeBlock', { reference: '@acme/ui@1.0.0/card/styles/component' })).toMatchObject({
      reference: '@acme/ui@1.0.0/card/styles/component',
      settings: { type: 'object', properties: { tone: { type: 'string' } } },
    });
  });
});
