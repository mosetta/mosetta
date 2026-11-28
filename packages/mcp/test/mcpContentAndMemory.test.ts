import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import type { IContentMutationTarget } from '@mosetta/content';
import type { IMembership, IProjectRecord } from '@mosetta/tenancy';
import {
  McpContentToolset,
  McpMemoryToolset,
  McpProtocolError,
  McpSiteCaller,
  McpToolError,
  editorContentModuleOf,
  latestEditorContent,
  meantArgs,
  memoryModuleOf,
  memoryTools,
  siteCaller,
} from '../src/mcp';
import type { IMcpTool, ISiteReach } from '../src/mcp';

const ALICE = { id: 'u_alice', via: 'oidc', login: 'alice' };
const CONTENT_MODULE = '_ns_mosetta-editor_t_server_n_content_v_0_1_0';
const TARGET: IContentMutationTarget = { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 };

function projectRecord(subdomain: string, extra: Partial<IProjectRecord> = {}): IProjectRecord {
  return {
    id: `p-${subdomain}`,
    namespace: subdomain,
    subdomain,
    status: 'active',
    mode: 'shared',
    storage: { bucket: null, prefix: `${subdomain}/` },
    createdAt: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

describe('McpSiteCaller', () => {
  afterEach(() => vi.restoreAllMocks());

  it('filters empty and null arguments in meantArgs while preserving falsy values', () => {
    expect(meantArgs({
      site: 'shop',
      draftId: '',
      path: null,
      preset: false,
      count: 0,
      extra: undefined,
    })).toEqual({
      site: 'shop',
      preset: false,
      count: 0,
      extra: undefined,
    });
  });

  it('resolves the newest editor distribution and caches latestEditorContent', async () => {
    const catalog = [
      { id: 'other', reference: { namespace: 'mosetta-ui', name: 'ui', type: 'distribution', version: '9.9.9' } },
      { id: 'ed1', reference: { namespace: 'mosetta-editor', name: 'mosetta-editor', type: 'distribution', version: '0.1.0' } },
      { id: 'ed2', reference: { namespace: 'mosetta-editor', name: 'mosetta-editor', type: 'distribution', version: '0.2.3' } },
    ];
    expect(editorContentModuleOf(catalog)).toBe('_ns_mosetta-editor_t_server_n_content_v_0_2_3');
    expect(McpSiteCaller.editorContentModuleOf('not-an-array')).toBeNull();

    let fetches = 0;
    const urls: string[] = [];
    const lookup = latestEditorContent('https://code.test/base/', (url) => {
      fetches += 1;
      urls.push(url);
      return Promise.resolve(Response.json(catalog));
    });
    expect(await lookup()).toBe('_ns_mosetta-editor_t_server_n_content_v_0_2_3');
    expect(await lookup()).toBe('_ns_mosetta-editor_t_server_n_content_v_0_2_3');
    expect(fetches).toBe(1);
    expect(urls).toEqual(['https://code.test/base/modules.json']);

    const failingLookup = McpSiteCaller.latestEditorContent('https://code.test', () => Promise.resolve(new Response('down', { status: 503 })));
    await expect(failingLookup()).rejects.toSatisfy((error: unknown) => (
      error instanceof McpProtocolError
      && AppError.isAppError(error, 'MCP_CATALOG_UNAVAILABLE')
      && error.message === 'the platform\'s catalog: 503'
    ));
  });

  it('forwards credentials and translates HTTP/JSON/domain errors in siteCaller and content()', async () => {
    const requests: Request[] = [];
    const reach: ISiteReach = {
      projectsDomain: 'mosetta.app',
      sitesOf: () => Promise.resolve<IMembership[]>([{ project: projectRecord('shop'), grants: [{ roleId: 'owner' }] }]),
      contentModule: () => Promise.resolve(CONTENT_MODULE),
      fetch: (request) => {
        requests.push(request);
        const path = new URL(request.url).pathname;
        if (path === '/ok') return Promise.resolve(Response.json({ hello: 'world' }));
        if (path === '/forbidden') return Promise.resolve(new Response('alice is not an editor', { status: 403 }));
        if (path === '/missing') return Promise.resolve(new Response('no site here', { status: 404 }));
        if (path === '/bad-json') return Promise.resolve(new Response('<html>502</html>', { status: 502 }));
        if (path === '/api-error') return Promise.resolve(Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 }));
        if (path === '/__mosetta__/preview/share') return Promise.resolve(new Response('not supported', { status: 501 }));
        if (path.endsWith('/domainFail')) return Promise.resolve(Response.json({ ok: false, code: 'CONFLICT', message: 'Stale' }));
        return Promise.resolve(Response.json({ ok: true, value: 7 }));
      },
    };

    const callback = siteCaller(reach, ALICE, { authorization: 'Bearer tok' });
    expect(await callback('shop', '/ok', undefined)).toEqual({ hello: 'world' });
    expect(requests[0].method).toBe('GET');
    expect(requests[0].headers.get('authorization')).toBe('Bearer tok');

    await expect(callback('shop', '/forbidden', {})).rejects.toThrow('alice does not edit shop');
    await expect(callback('shop', '/missing', {})).rejects.toThrow('there is no site shop');
    await expect(callback('shop', '/bad-json', undefined)).rejects.toThrow('shop answered 502: <html>502</html>');
    await expect(callback('shop', '/api-error', undefined)).rejects.toThrow('Quota exceeded');

    const caller = new McpSiteCaller(reach, ALICE, { authorization: 'Bearer tok' });
    expect(await caller.content('shop', 'ping', {})).toEqual({ value: 7 });
    await expect(caller.content('shop', 'domainFail', {})).rejects.toThrow('CONFLICT: Stale');

    // previewLink falls back cleanly when share-link endpoint fails.
    const fallbackUrl = await caller.previewLink({
      site: 'shop',
      kind: 'pages',
      name: 'home',
      draft: 'd-000001',
      pattern: '/home',
    });
    expect(fallbackUrl).toBe('https://shop.mosetta.app/home?previewToken=home.d-000001');

    const noEditor = new McpSiteCaller({ ...reach, contentModule: () => Promise.resolve(null) }, ALICE, {});
    await expect(noEditor.content('shop', 'listPages', {})).rejects.toThrow('the editor is not deployed');
  });
});

describe('McpContentToolset', () => {
  afterEach(() => vi.unstubAllGlobals());

  function mockReach(withBrowser = false): ISiteReach {
    const doc = {
      id: 'home',
      reference: '_ns_shop_t_component_n_page_v_1_0_0',
      pattern: '/',
      seq: 1,
      children: [{ id: 'hero', reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_1', settings: { text: 'Hi' }, children: [] }],
    };
    return {
      projectsDomain: 'mosetta.app',
      sitesOf: () => Promise.resolve<IMembership[]>([
        { project: projectRecord('shop', { publicOrigin: 'https://shop.example' }), grants: [{ roleId: 'owner' }] },
      ]),
      contentModule: () => Promise.resolve(CONTENT_MODULE),
      browser: withBrowser ? { quickAction: () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } })) } : null,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === '/__mosetta__/project') return Promise.resolve(Response.json({ capabilities: { scopes: '/scopes' }, disabledDistributions: [] }));
        if (path === '/scopes') return Promise.resolve(Response.json({ scopes: [{ id: 'common' }] }));
        if (path === '/__mosetta__/preview/share') return Promise.resolve(Response.json({ url: 'https://shop.mosetta.app/?grant=1', expiresAt: '2026-01-02T00:00:00Z' }));
        if (path === '/__mosetta__/media/upload') return Promise.resolve(Response.json({ ticket: 'a'.repeat(64), upload: { method: 'PUT', url: 'https://put.test', headers: {} } }));
        if (path === '/__mosetta__/media/complete') return Promise.resolve(Response.json({ reference: '/media/r1', resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222' }));
        if (path === '/__mosetta__/media/publish') return Promise.resolve(Response.json({ url: 'https://cdn.test/img.png' }));
        const action = path.split('/').pop();
        if (action === 'listPages') return Promise.resolve(Response.json({ ok: true, pages: [{ name: 'home', target: TARGET, meta: { scopeId: 'common', live: 1 }, livePattern: '/', drafts: [] }] }));
        if (action === 'loadPage') return Promise.resolve(Response.json({ ok: true, target: TARGET, page: { rev: 1, meta: { live: 1 }, doc } }));
        if (action === 'loadPageDraft') return Promise.resolve(Response.json({ ok: true, target: TARGET, draft: { doc } }));
        if (action === 'listComponents') return Promise.resolve(Response.json({ ok: true, components: [{ id: '_ns_shop_t_component_n_page_v_1_0_0', reference: { namespace: 'shop', name: 'page', type: 'component', version: '1.0.0' }, isRoot: true }] }));
        if (action === 'savePageDraft') return Promise.resolve(Response.json({ ok: true, warnings: [] }));
        if (action === 'publishPage') return Promise.resolve(Response.json({ ok: true, live: 2 }));
        if (action === 'discardPageDraft') return Promise.resolve(Response.json({ ok: true }));
        return Promise.resolve(Response.json({ ok: false, code: 'UNKNOWN', message: action ?? 'unknown' }));
      },
    };
  }

  it('composes 20 tools without browser and 21 with browser, and runs core tools end to end', async () => {
    const withoutBrowser = McpContentToolset.forReach(mockReach(false), ALICE, {}).tools();
    const withBrowser = McpContentToolset.forReach(mockReach(true), ALICE, {}).tools();
    expect(withoutBrowser).toHaveLength(20);
    expect(withBrowser).toHaveLength(21);
    expect(withBrowser.some((tool) => tool.name === 'look_at_page')).toBe(true);

    const call = (name: string, args: Record<string, unknown> = {}) => withoutBrowser.find((tool) => tool.name === name)!.call(args);

    expect(await call('list_sites')).toEqual([{
      site: 'shop',
      address: 'https://shop.mosetta.app',
      publicAddress: 'https://shop.example',
      namespace: 'shop',
      roles: ['owner'],
    }]);
    expect(await call('list_scopes', { site: 'shop' })).toEqual({ scopes: [{ id: 'common' }] });
    expect(await call('read_page', { site: 'shop', name: 'home', format: 'nodes' })).toMatchObject({ blocks: 2, live: true });
    expect(await call('read_node', { site: 'shop', name: 'home', node: 'hero' })).toMatchObject({ node: { id: 'hero' } });
    expect(await call('share_preview', { site: 'shop', name: 'home' })).toMatchObject({ rev: 1, url: 'https://shop.mosetta.app/?grant=1' });
    expect(await call('media_upload_url', {
      site: 'shop',
      scopeId: 'common',
      name: 'pic.png',
      type: 'image/png',
      size: 100,
      sha256: 'a'.repeat(64),
    })).toMatchObject({ ticket: 'a'.repeat(64) });
    expect(await call('complete_media', { site: 'shop', ticket: 'a'.repeat(64) })).toMatchObject({ reference: '/media/r1' });
    expect(await call('publish_media', {
      site: 'shop',
      resourceId: '11111111-1111-1111-1111-111111111111',
      incarnation: '22222222-2222-2222-2222-222222222222',
    })).toEqual({ url: 'https://cdn.test/img.png' });
  });

  it('validates read_web_page responses and surfaces network/content-type errors as McpToolError', async () => {
    vi.stubGlobal('fetch', (url: string) => {
      if (url === 'https://article.test/ok') {
        return Promise.resolve(new Response('<html><head><title>Hello</title></head><body><h1>Hi</h1><p>Body</p></body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }));
      }
      if (url === 'https://article.test/bin') {
        return Promise.resolve(new Response('bin', { headers: { 'content-type': 'application/octet-stream' } }));
      }
      if (url === 'https://article.test/fail') {
        return Promise.resolve(new Response('err', { status: 500 }));
      }
      return Promise.reject(new Error('network down'));
    });

    const tools = McpContentToolset.forReach(mockReach(), ALICE, {}).tools();
    const readWeb = tools.find((tool) => tool.name === 'read_web_page')!;

    const page = await readWeb.call({ url: 'https://article.test/ok' }) as { title: string; text: string };
    expect(page.title).toBe('Hello');
    expect(page.text).toContain('Body');
    await expect(readWeb.call({ url: 'https://article.test/bin' })).rejects.toThrow(McpToolError);
    await expect(readWeb.call({ url: 'https://article.test/fail' })).rejects.toThrow('answered 500');
    await expect(readWeb.call({ url: 'https://article.test/net' })).rejects.toThrow('network down');
  });
});

describe('McpMemoryToolset', () => {
  it('maps content module ids and executes read/create/edit notes and list_resources', async () => {
    expect(memoryModuleOf(CONTENT_MODULE)).toBe('_ns_mosetta-editor_t_server_n_memory_v_0_1_0');
    expect(McpMemoryToolset.memoryModuleOf(CONTENT_MODULE)).toBe('_ns_mosetta-editor_t_server_n_memory_v_0_1_0');

    const calls: { site: string; path: string; body: unknown }[] = [];
    const onSite = (site: string, path: string, body: unknown) => {
      calls.push({ site, path, body });
      if (path.endsWith('/readNotes')) return Promise.resolve({ notes: { text: '# Notes', rev: 1 } });
      if (path.endsWith('/createNotes')) return Promise.resolve({ ok: true, target: TARGET, rev: 1 });
      if (path.endsWith('/toolEditNotes')) return Promise.resolve({ ok: false, message: 'Stale rev' });
      return Promise.resolve({
        resources: [
          { kind: 'github', title: 'org/repo', href: 'https://github.com/org/repo', addedBy: { login: 'alice' } },
          { kind: 'web', title: 'Old site', href: 'https://old.example', addedBy: { login: 'bob' } },
        ],
      });
    };

    const tools = memoryTools(onSite, () => Promise.resolve(CONTENT_MODULE));
    const byName = (name: string): IMcpTool => tools.find((tool) => tool.name === name)!;

    expect(await byName('read_notes').call({ site: 'shop' })).toEqual({ text: '# Notes', rev: 1 });
    expect(await byName('create_notes').call({ site: 'shop', scopeId: 'common', text: 'Hello' })).toEqual({ ok: true, target: TARGET, rev: 1 });
    await expect(byName('edit_notes').call({ site: 'shop', target: TARGET, append: 'More' })).rejects.toThrow('Stale rev');
    expect(await byName('list_resources').call({ site: 'shop' })).toEqual({
      resources: [
        { kind: 'repository', title: 'org/repo', address: 'https://github.com/org/repo', linkedBy: 'alice' },
        { kind: 'site', title: 'Old site', address: 'https://old.example', linkedBy: 'bob' },
      ],
    });
    expect(calls[0].path).toBe('/api/server-action/_ns_mosetta-editor_t_server_n_memory_v_0_1_0/readNotes');

    await expect(byName('read_notes').call({ site: '' })).rejects.toThrow('Name the site');
    const noEditor = new McpMemoryToolset(onSite, () => Promise.resolve(null)).tools();
    await expect(noEditor[0].call({ site: 'shop' })).rejects.toThrow('the editor is not deployed');
  });
});
