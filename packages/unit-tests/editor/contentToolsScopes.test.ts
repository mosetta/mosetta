import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DiContainer } from '../../di/src/di';
import { ContentRepository, CONTENT_REPOSITORY_TOKEN } from '../../content/src/repository';
import { CONTENT_TRANSPORT_TOKEN } from '../../content/src/transport';
import type { IContentTransport } from '../../content/src/transport';
import { CALLER_TOKEN, siteOfRequest } from '../../server-action/src/core/core';
import type { ICaller, ISiteOfCall } from '../../server-action/src/core/core';
import { __createSyntheticServerActionToken, DATABASE_TOKEN, REQUEST_TOKEN, SITE_TOKEN } from '../../server-action/src/server/server';
import { ProjectAccess } from '../../server-action/src/access/access';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import { handleScopes } from '../../cloudflare/src/scopes';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { CONTENT_TOOLS } from '../../editor/tiles/content/contentTools';
import { CATALOG_TOKEN, CatalogService } from '../../editor/tiles/content/contentBase';

const ROOT = '_ns_shop_t_component_n_page_v_1_0_0';
type TArgs = Record<string, unknown>;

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

function actions(caller: ICaller, request: Request, site?: ISiteOfCall) {
  const { content, transport } = memoryContent();
  const catalog = new CatalogService([]);
  vi.spyOn(catalog, 'entries').mockResolvedValue([{ id: ROOT, reference: { namespace: 'shop', type: 'component', name: 'page', version: '1.0.0' }, isRoot: true, hasEditor: false }]);
  const di = new DiContainer();
  di.registerServices(...CONTENT_TOOLS);
  di.registerValueOfToken(CONTENT_REPOSITORY_TOKEN, content);
  di.registerValueOfToken(CONTENT_TRANSPORT_TOKEN, transport);
  di.registerValueOfToken(CATALOG_TOKEN, catalog);
  di.registerValueOfToken(REQUEST_TOKEN, request);
  di.registerValueOfToken(CALLER_TOKEN, caller);
  di.registerValueOfToken(DATABASE_TOKEN, {} as never);
  di.registerValueOfToken(SITE_TOKEN, site ?? siteOfRequest(request));
  const action = (name: string) => di.getByToken(__createSyntheticServerActionToken<TArgs, TArgs>(name));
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
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench/pages/home?scope=common'), { projectId: 'project', scopeIds: ['common', 'blog'] });
    const caller: ICaller = { id: 'author', may: [{ projectId: 'project', permission: 'content.edit', scopeId: 'blog' }] };
    const { action, call, content, transport } = actions(caller, request);
    const writes = vi.spyOn(transport, 'write');
    for (const name of ['toolCreatePage', 'toolCreatePrefab']) {
      const schema = action(name).createSchema({ builder: z });
      expect(schema.safeParse({ name: 'newPage', route: '/new', children: [] }).success).toBe(false);
      expect(await action(name).authorize({ caller, request, input: { scopeId: 'common' }, block: null })).toBe(false);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
    expect(await call('toolCreatePage', { scopeId: 'blog', name: 'about', route: '/about', root: ROOT })).toMatchObject({ ok: true, scopeId: 'blog' });
    expect(await call('toolCreatePrefab', { scopeId: 'blog', name: 'contact', children: [] })).toMatchObject({ ok: true, scopeId: 'blog' });
    expect((await content.meta('pages', 'about')).scopeId).toBe('blog');
    expect((await content.meta('prefabs', 'contact')).scopeId).toBe('blog');
  });

  it('uses the private site callback for preview and upload doors without copying request credentials', async () => {
    const globalFetch = vi.fn(() => Promise.reject(new Error('host doors require the private callback')));
    vi.stubGlobal('fetch', globalFetch);
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench', {
      headers: { authorization: 'Bearer parent-stays-at-host', cookie: 'private-cookie=stays-at-host' },
    }), { projectId: 'project', scopeIds: ['common', 'blog'] });
    const caller: ICaller = { id: 'author', may: ['content.edit', 'content.read'].map((permission) => ({ projectId: 'project', permission, scopeId: 'blog' })) };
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
      expect(input).toEqual({ scopeId: 'blog', name: 'cover.png', type: 'image/png', size: 5 });
      return Response.json({ upload: { method: 'PUT', url: 'https://staging.test/object', headers: {} } });
    });
    const { call } = actions(caller, request, siteOfRequest(request, { fetch: reach }));
    expect(await call('toolCreatePage', { scopeId: 'blog', name: 'about', route: '/about', root: ROOT }))
      .toMatchObject({ ok: true, preview: 'https://site.test/about?previewGrant=host-created' });
    expect(await call('toolMediaUploadUrl', { scopeId: 'blog', name: 'cover.png', type: 'image/png', size: 5 }))
      .toMatchObject({ ok: true, upload: { url: 'https://staging.test/object' } });
    expect(reach).toHaveBeenCalledTimes(2);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('filters lists by saved scope while retaining the caller\'s independent read permissions', async () => {
    const request = ProjectAccess.withContext(new Request('https://site.test/workbench?scope=common'), { projectId: 'project', scopeIds: ['common', 'blog'] });
    const caller: ICaller = { id: 'reader', may: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] };
    const { call, content } = actions(caller, request);
    const page = { id: 'post', reference: ROOT, pattern: '/post', children: [] };
    await content.create('pages', 'post', page, 'blog');
    await content.create('pages', 'home', { ...page, id: 'home', pattern: '/' }, 'common');
    await content.create('prefabs', 'footer', { id: 'footer', children: [] }, 'blog', 'unit');
    expect(await call('toolListPages', {})).toMatchObject({ ok: true, pages: [{ name: 'post', scopeId: 'blog' }] });
    expect(await call('toolListPages', { scopeId: 'common' })).toEqual({ ok: true, pages: [] });
    expect(await call('toolListPages', { kind: 'prefabs', scopeId: 'blog' })).toMatchObject({ ok: true, pages: [{ name: 'footer', scopeId: 'blog' }] });
  });
});
