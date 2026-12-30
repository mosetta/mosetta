// The assistant's toolbox (MCP): a platform token says who calls before any message is read; the
// protocol is answered statelessly, one JSON answer per POST; the content tools act on a site AS
// the token's owner — the site's own gate decides, the token travels on, a draft is saved over
// only the sequence the caller read.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IContentMutationTarget } from '../../content/src/mutations';
import type { IMembership, IProjectRecord } from '../../tenancy/src/tenancy';
import { apiIdentityFixture } from './apiIdentityFixture';
import { MCP_PROTOCOL_VERSIONS, McpContentToolset, McpMemoryToolset, McpProtocolServer, McpSiteCaller, McpToolError, PICTURES } from '../../mcp/src/mcp';
import type { IMcpServer, IMcpTool, ISiteReach } from '../../mcp/src/mcp';
import type { IBrowserBinding } from '../../web-scout/src/web-scout';
import { bindable, settingsJsonSchema, z } from '../../settings/src/settings';

/** a paragraph block's settings, as the newest text block's catalog entry describes them */
const TEXT_SETTINGS = settingsJsonSchema(z.object({
  text: bindable(z.string().describe('the words')),
  tone: z.enum(['default', 'muted']).describe('how loud the words are'),
}).describe('A paragraph of words'));

const MCP = 'https://api.example.org/mcp';

async function server(tools: (login: string) => IMcpTool[] = () => []) {
  const authority = await apiIdentityFixture();
  const { token } = await authority.issue(authority.octocat);
  const mcp: IMcpServer = { name: 'mosetta', version: '0.1.0', instructions: 'be kind',
    authenticate: (request) => authority.identity(request).person(), tools: (caller) => tools(caller.login) };
  const post = (body: unknown, bearer: string | null = token) => new McpProtocolServer(mcp).serve(new Request(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  return { mcp, post, token };
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

describe('the protocol', () => {
  it('a platform token first: none, or one that stands for nobody, is a 401 that says Bearer', async () => {
    const { post } = await server();
    const none = await post(rpc(1, 'ping'), null);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Bearer');
    const wrong = await post(rpc(1, 'ping'), 'mst_nobody');
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toContain('invalid_token');
  });

  it('initialize agrees on a revision, names the server and its tools capability; notifications are accepted', async () => {
    const { post } = await server();
    const init = (await (await post(rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }))).json()) as { result: Record<string, unknown> };
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosetta' }, instructions: 'be kind' });
    const future = (await (await post(rpc(2, 'initialize', { protocolVersion: '2099-01-01' }))).json()) as { result: { protocolVersion: string } };
    expect(future.result.protocolVersion, 'an unknown revision gets the newest spoken here').toBe(MCP_PROTOCOL_VERSIONS[0]);
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe('');
    expect(((await (await post(rpc(3, 'ping'))).json()) as { result: unknown }).result).toEqual({});
  });

  it('errors the JSON-RPC way; a failing tool answers as a result the model reads', async () => {
    const tools = (): IMcpTool[] => [
      { name: 'boom', description: 'fails', inputSchema: { type: 'object' }, call: () => Promise.reject(new McpToolError('CONFLICT: read again', ['seq'])) },
      { name: 'echo', description: 'says back', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true }, call: (args) => Promise.resolve(args) },
    ];
    const { post } = await server(tools);
    const listed = (await (await post(rpc(1, 'tools/list'))).json()) as { result: { tools: { name: string; annotations?: unknown }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual(['boom', 'echo']);
    expect(listed.result.tools[1].annotations).toEqual({ readOnlyHint: true });

    const echoed = (await (await post(rpc(2, 'tools/call', { name: 'echo', arguments: { a: 1 } }))).json()) as { result: { content: { type: string; text: string }[]; isError?: boolean } };
    expect(echoed.result.isError).toBeUndefined();
    expect(JSON.parse(echoed.result.content[0].text)).toEqual({ a: 1 });
    const failed = (await (await post(rpc(3, 'tools/call', { name: 'boom' }))).json()) as { result: { content: { text: string }[]; isError: boolean } };
    expect(failed.result.isError).toBe(true);
    expect(JSON.parse(failed.result.content[0].text)).toEqual({ error: 'CONFLICT: read again', details: ['seq'] });

    expect(((await (await post(rpc(4, 'tools/call', { name: 'nope' }))).json()) as { error: { code: number } }).error.code).toBe(-32602);
    expect(((await (await post(rpc(5, 'resources/list'))).json()) as { error: { code: number } }).error.code).toBe(-32601);
    expect((await post('{not json')).status).toBe(400);
    const batch = (await (await post([rpc(6, 'ping'), { jsonrpc: '2.0', method: 'notifications/x' }, rpc(7, 'ping')])).json()) as { id: number }[];
    expect(batch.map((a) => a.id)).toEqual([6, 7]);
  });

  it('no stream is opened from the server\'s side: GET is not served', async () => {
    const { mcp, token } = await server();
    const res = await new McpProtocolServer(mcp).serve(new Request(MCP, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } }));
    expect(res.status).toBe(405);
  });
});

// ---- a site as the tools see it: the editor's content actions behind the site's gate ----

const CONTENT = '@mosetta/editor@0.0.13/content/server';
const HOME_TARGET: IContentMutationTarget = { resourceId: 'resource-pages-home', incarnation: 'incarnation-pages-home', accessVersion: 1 };
const BANNER_TARGET: IContentMutationTarget = { resourceId: 'resource-prefabs-banner', incarnation: 'incarnation-prefabs-banner', accessVersion: 1 };
const record = (subdomain: string, extra: Partial<IProjectRecord> = {}): IProjectRecord => ({
  id: `p-${subdomain}`, namespace: subdomain, subdomain, status: 'active', mode: 'shared', storage: { bucket: null, prefix: `${subdomain}/` }, createdAt: '2026-10-01T00:00:00Z', ...extra,
});

function fakeSite(editorToken: string, { started, scopeCapability = '/project/scopes', scopeStatus = 200, readAllowed = true }: { started?: string; scopeCapability?: unknown; scopeStatus?: number; readAllowed?: boolean } = {}) {
  const drafts = new Map<string, Record<string, unknown>>();
  const live = new Map<string, { rev: number; doc: Record<string, unknown> }>([
    ['home', { rev: 2, doc: { id: 'home', reference: 'shop@1.0.0/page', pattern: '/', children: [] } }],
  ]);
  const seen: Request[] = [];
  const writes: string[] = [];
  const targets = new Map<string, IContentMutationTarget>([['pages/home', HOME_TARGET],
    ['prefabs/theme', { resourceId: 'resource-prefabs-theme', incarnation: 'incarnation-prefabs-theme', accessVersion: 1 }],
    ['prefabs/wip', { resourceId: 'resource-prefabs-wip', incarnation: 'incarnation-prefabs-wip', accessVersion: 1 }]]);
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const reach: ISiteReach = {
    projectsDomain: 'mosetta.app',
    publicFetch: (input, init) => fetch(input, init),
    sitesOf: () => Promise.resolve<IMembership[]>([
      { project: record('shop'), grants: [{ roleId: 'owner' }] },
      { project: record('old', { status: 'suspended' }), grants: [{ roleId: 'editor' }] },
    ]),
    contentModule: () => Promise.resolve(CONTENT),
    async fetch(request) {
      seen.push(request.clone());
      const url = new URL(request.url);
      if (url.hostname !== 'shop.mosetta.app') return new Response('There is no site at that host.', { status: 404 });
      if (request.headers.get('authorization') !== `Bearer ${editorToken}`) return new Response('eve is not an editor of this project', { status: 403 });
      if (url.pathname === '/__mosetta__/project') return answer({ editor: true, disabledDistributions: ['@mosetta/blog-kit'], capabilities: scopeCapability === null ? {} : { scopes: scopeCapability } });
      if (url.pathname === '/project/scopes') return scopeStatus === 200 ? answer({ projectId: 'p-shop', revision: 3, create: false,
        scopes: [{ id: 'common', title: 'Common', description: '', revision: 1, manage: false }, { id: 'blog', title: 'Blog', description: 'Posts', revision: 2, manage: false }] })
        : answer({ error: { message: 'This list is for project participants.' } }, scopeStatus);
      if (url.pathname === '/__mosetta__/media/upload') return answer({ ticket: 'a'.repeat(64), expiresAtMs: Date.now() + 60_000, upload: { method: 'PUT', url: 'https://r2.example/put', headers: { 'content-type': 'image/png' } } });
      if (url.pathname === '/__mosetta__/media/complete') {
        const input = await request.json() as { ticket: string };
        return input.ticket === 'a'.repeat(64) ? answer({ reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222', resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222' }) : answer({ error: { code: 'FORBIDDEN' } }, 403);
      }
      if (url.pathname === '/__mosetta__/media/publish') return answer({ url: 'https://cdn.example/media/published.png' });
      if (url.pathname === '/__mosetta__/preview/share') {
        const asked = (await request.json()) as { previewToken: string; path: string; hours: number };
        return answer({ url: `https://shop.mosetta.app${asked.path}?previewToken=${asked.previewToken}&previewGrant=g${asked.hours}`, expiresAt: '2026-10-16T00:00:00.000Z' });
      }
      const action = url.pathname.slice(`/api/server-action/${CONTENT}/`.length);
      const input = (await request.json()) as Record<string, unknown>;
      const key = `${String(input.name)}/${String(input.draftId)}`;
      const entity = `${typeof input.kind === 'string' ? input.kind : 'pages'}/${String(input.name)}`;
      if (!readAllowed && ['loadPage', 'loadPageDraft'].includes(action)) return answer({ error: { code: 'FORBIDDEN', message: 'content.read denied' } }, 403);
      if (['createPageDraft', 'savePageDraft', 'publishPage', 'discardPageDraft'].includes(action)) {
        const target = input.target as Partial<IContentMutationTarget> | undefined;
        if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).some(key => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
          || typeof target.resourceId !== 'string' || !target.resourceId.length || target.resourceId.length > 512
          || typeof target.incarnation !== 'string' || !target.incarnation.length || target.incarnation.length > 512
          || !Number.isSafeInteger(target.accessVersion) || (target.accessVersion as number) < 1) return answer({ ok: false, code: 'INVALID_INPUT', message: 'target' });
        const expected = targets.get(entity);
        if (!expected || target.resourceId !== expected.resourceId || target.incarnation !== expected.incarnation || target.accessVersion !== expected.accessVersion)
          return answer({ ok: false, code: 'CONFLICT', message: 'Resource changed' });
      }
      switch (action) {
        case 'listComponents':
          return answer({
            ok: true,
            components: [
              { id: '@mosetta/editor@0.0.13/page', reference: { namespace: '@mosetta/editor', name: 'page', type: 'component', version: '0.0.13' }, isRoot: true },
              { id: 'shop@1.0.0/page', reference: { namespace: 'shop', name: 'page', type: 'component', version: '1.0.0' }, isRoot: true },
              { id: '@mosetta/ui-kit-react@0.0.9/text', reference: { namespace: '@mosetta/ui-kit-react', name: 'text', type: 'component', version: '0.0.9' } },
              { id: '@mosetta/ui-kit-react@0.0.10/text', reference: { namespace: '@mosetta/ui-kit-react', name: 'text', type: 'component', version: '0.0.10' }, settings: TEXT_SETTINGS, docUrl: 'https://cdn.example/@mosetta/ui-kit-react@0.0.10/text/doc.md' },
              { id: '@mosetta/editor@0.0.13/canvas', reference: { namespace: '@mosetta/editor', name: 'canvas', type: 'component', version: '0.0.13' }, internal: true },
              { id: '@mosetta/blog-kit@0.0.1/list', reference: { namespace: '@mosetta/blog-kit', name: 'list', type: 'component', version: '0.0.1' } },
            ],
            prefabs: [{ namespace: '@mosetta/ui-kit-react', name: 'card', version: '0.0.2', reference: '@mosetta/ui-kit-react@live/card/prefab' }],
            distributions: [{ namespace: '@mosetta/ui-kit-react', version: '0.0.10', title: 'UI' }, { namespace: '@mosetta/editor', version: '0.0.13', title: 'Editor', internal: true }],
          });
        case 'listPages':
          return answer({ ok: true, pages: input.kind === 'prefabs'
            ? [{ name: 'theme', target: targets.get('prefabs/theme'), meta: { scopeId: 'common', accessVersion: 1, live: 1, versions: {} }, drafts: [], livePattern: null }, { name: 'wip', target: targets.get('prefabs/wip'), meta: { scopeId: 'common', accessVersion: 1, live: null, versions: {} }, drafts: [], livePattern: null }]
            : [{ name: 'home', target: targets.get('pages/home'), meta: { scopeId: 'common', accessVersion: 1, live: 2, versions: {} }, livePattern: '/', drafts: [...drafts].map(([k, d]) => ({ id: k.split('/')[1], seq: d.seq, title: d.title, createdAt: d.createdAt, pattern: d.pattern })) }] });
        case 'loadPage':
          return answer({ ok: true, target: targets.get(entity), page: { name: input.name, rev: input.rev ?? 2, meta: { live: 2 }, doc: live.get(String(input.name))!.doc } });
        case 'prefabTrees':
          return answer({ ok: true, prefabs: (input.names as string[]).includes('theme') ? [{ name: 'theme', rev: 1, doc: {
            id: 'theme', reference: 'shop@1.0.0/page', pattern: '/',
            children: [{ id: 'title', reference: '@mosetta/ui-kit-react@0.0.10/text', children: [] }, { id: 'body', reference: '@mosetta/ui-kit-react@0.0.4/outlet', children: [] }],
            fields: [{ node: 'title', setting: 'text', label: 'Title' }],
          } }] : [] });
        case 'createPageDraft': {
          const doc = { ...live.get(String(input.name))!.doc, seq: 1, createdAt: '2026-10-15T00:00:00Z', title: 'quiet otter', baseRev: input.fromRev ?? 2 };
          drafts.set(`${String(input.name)}/d-000001`, doc);
          writes.push(action);
          return answer({ ok: true, draftId: 'd-000001', target: targets.get(entity) });
        }
        case 'createPage':
          targets.set(entity, { resourceId: 'resource-' + entity.replace('/', '-'), incarnation: 'incarnation-' + entity.replace('/', '-'), accessVersion: 1 });
          drafts.set(`${String(input.name)}/d-000002`, { ...(input.page as object), seq: 1, createdAt: '2026-10-15T00:00:00Z', title: 'brave fox' });
          writes.push(action);
          return answer({ ok: true, draftId: 'd-000002', target: targets.get(entity), ...(input.preset === true && started ? { started } : {}) });
        case 'loadPageDraft':
          return drafts.has(key) ? answer({ ok: true, target: targets.get(entity), draft: { name: input.name, id: input.draftId, doc: drafts.get(key) } }) : answer({ ok: false, code: 'NOT_FOUND', message: 'no such draft' });
        case 'savePageDraft': {
          const page = input.page as Record<string, unknown>;
          if (page.seq !== (drafts.get(key)!.seq as number) + 1) return answer({ ok: false, code: 'CONFLICT', message: 'seq' });
          drafts.set(key, page);
          writes.push(action);
          return answer({ ok: true, warnings: [] });
        }
        case 'publishPage':
          drafts.delete(key);
          writes.push(action);
          return answer({ ok: true, live: 3 });
        case 'discardPageDraft':
          drafts.delete(key);
          writes.push(action);
          return answer({ ok: true });
        default:
          return answer({ error: { code: 'NO_ACTION' } }, 404);
      }
    },
  };
  return { reach, drafts, seen, targets, writes };
}

const call = (tools: IMcpTool[], name: string, args: Record<string, unknown> = {}) => tools.find((t) => t.name === name)!.call(args);

describe('the content tools', () => {
  const owner = { id: 'u_octocat', via: 'github', login: 'Octocat' };
  const tools = (token = 'site-owner-pass') => {
    const site = fakeSite('site-owner-pass');
    return { ...site, tools: McpContentToolset.forReach(site.reach, owner, { authorization: `Bearer ${token}` }).tools() };
  };

  it('the person\'s live shared sites, with addresses and the namespace their prefabs go by', async () => {
    const { tools: t } = tools();
    expect(await call(t, 'list_sites')).toEqual([{ site: 'shop', address: 'https://shop.mosetta.app', namespace: 'shop', roles: ['owner'] }]);
  });

  it('discovers scopes at the host capability with the caller\'s credential and preserves the host\'s refusal', async () => {
    const { tools: t, seen } = tools();
    expect(await call(t, 'list_scopes', { site: 'shop' })).toEqual({ projectId: 'p-shop', revision: 3, create: false,
      scopes: [{ id: 'common', title: 'Common', description: '', revision: 1, manage: false }, { id: 'blog', title: 'Blog', description: 'Posts', revision: 2, manage: false }] });
    expect(seen.map((request) => new URL(request.url).pathname)).toEqual(['/__mosetta__/project', '/project/scopes']);
    expect(seen.every((request) => request.method === 'GET' && request.headers.get('authorization') === 'Bearer site-owner-pass')).toBe(true);
    const refused = fakeSite('site-owner-pass', { scopeStatus: 403 });
    await expect(call(McpContentToolset.forReach(refused.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools(), 'list_scopes', { site: 'shop' }))
      .rejects.toThrow('This list is for project participants.');
  });

  it.each([null, '//elsewhere.example/scopes', 'https://elsewhere.example/scopes'])('refuses an absent or invalid scope capability (%s) without guessing another door', async (scopeCapability) => {
    const site = fakeSite('site-owner-pass', { scopeCapability });
    await expect(call(McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools(), 'list_scopes', { site: 'shop' }))
      .rejects.toThrow('This host does not provide resource scopes.');
    expect(site.seen.map((request) => new URL(request.url).pathname)).toEqual(['/__mosetta__/project']);
  });

  it.each(['create_page', 'create_prefab'])('%s requires an explicit scope before any outbound request', async (tool) => {
    const site = fakeSite('site-owner-pass');
    const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    const contentModule = vi.spyOn(site.reach, 'contentModule');
    for (const scopeId of [undefined, null, '', '*', '../common']) {
      await expect(call(t, tool, { site: 'shop', name: 'about', pattern: '/about', children: [], scopeId })).rejects.toThrow('scopeId');
    }
    expect(site.seen).toHaveLength(0);
    expect(contentModule).not.toHaveBeenCalled();
    expect(t.find((one) => one.name === tool)!.inputSchema.required).toContain('scopeId');
  });

  it('passes explicit creation scopes and optional listing filters exactly, and returns the saved scope', async () => {
    const { tools: t, seen } = tools();
    expect(await call(t, 'create_page', { site: 'shop', scopeId: 'blog', name: 'about', pattern: '/about' })).toMatchObject({ scopeId: 'blog' });
    expect(await call(t, 'create_prefab', { site: 'shop', scopeId: 'blog', name: 'contact', children: [] })).toMatchObject({ scopeId: 'blog' });
    const creations = await Promise.all(seen.filter((request) => request.url.endsWith('/createPage')).map((request) => request.json()));
    expect(creations).toEqual([
      { name: 'about', scopeId: 'blog', page: { id: 'about', reference: 'shop@1.0.0/page', pattern: '/about', ssr: true, children: [] }, preset: true },
      { name: 'contact', scopeId: 'blog', page: { id: 'contact', reference: 'shop@1.0.0/page', pattern: '/', children: [] }, kind: 'prefabs' },
    ]);
    const pages = await call(t, 'list_pages', { site: 'shop', scopeId: 'common' });
    expect(pages).toMatchObject([{ name: 'home', scopeId: 'common' }]);
    await call(t, 'list_pages', { site: 'shop', kind: 'prefabs', scopeId: 'blog' });
    await call(t, 'list_pages', { site: 'shop' });
    expect(await Promise.all(seen.filter((request) => request.url.endsWith('/listPages')).map((request) => request.json())))
      .toEqual([{ kind: 'pages', scopeId: 'common' }, { kind: 'prefabs', scopeId: 'blog' }, { kind: 'pages' }]);
    const outbound = seen.length;
    await expect(call(t, 'list_pages', { site: 'shop', scopeId: '*' })).rejects.toThrow('scopeId');
    expect(seen).toHaveLength(outbound);
  });

  it('every call carries the person\'s token to the site; a site they do not edit says so', async () => {
    const { tools: t, seen } = tools();
    await call(t, 'list_pages', { site: 'shop' });
    expect(seen[0].url).toBe(`https://shop.mosetta.app/api/server-action/${CONTENT}/listPages`);
    expect(seen[0].headers.get('authorization')).toBe('Bearer site-owner-pass');
    const stranger = McpContentToolset.forReach(fakeSite('site-owner-pass').reach, { id: 'u_eve', via: 'github', login: 'eve' }, { authorization: 'Bearer site-stranger-pass' }).tools();
    await expect(call(stranger, 'list_pages', { site: 'shop' })).rejects.toThrow('eve does not edit shop');
    await expect(call(t, 'list_pages', { site: 'nowhere' })).rejects.toThrow('there is no site nowhere');
    await expect(call(t, 'list_pages', { site: '../etc' }), 'arguments are checked before anything leaves').rejects.toThrow(McpToolError);
  });

  it('exposes managed targets in schemas, lists and reads, and preserves archived fork input', async () => {
    const { tools: t, seen, drafts } = tools();
    for (const name of ['create_draft', 'edit_draft', 'save_draft', 'publish_page', 'discard_draft']) {
      const input = t.find(tool => tool.name === name)!.inputSchema as { required: string[]; properties: { target: { required: string[]; additionalProperties: boolean } } };
      expect(input.required).toContain('target');
      expect(input.properties.target.required).toEqual(['resourceId', 'incarnation', 'accessVersion']);
      expect(input.properties.target.additionalProperties).toBe(false);
    }
    expect(await call(t, 'list_pages', { site: 'shop' })).toMatchObject([{ name: 'home', target: HOME_TARGET }]);
    expect(await call(t, 'read_page', { site: 'shop', name: 'home', rev: 1, full: true })).toMatchObject({ target: HOME_TARGET, rev: 1, live: false });
    expect(await call(t, 'read_node', { site: 'shop', name: 'home', node: 'home' })).toMatchObject({ target: HOME_TARGET, node: { id: 'home' } });
    expect(await call(t, 'create_draft', { site: 'shop', name: 'home', target: HOME_TARGET, fromRev: 1 }))
      .toEqual({ name: 'home', target: HOME_TARGET, draftId: 'd-000001' });
    expect(drafts.get('home/d-000001')).toMatchObject({ baseRev: 1 });
    const fork = seen.find(request => request.url.endsWith('/createPageDraft'))!;
    expect(await fork.json()).toEqual({ name: 'home', target: HOME_TARGET, kind: 'pages', fromRev: 1 });
    expect(await call(t, 'read_page', { site: 'shop', name: 'home', draftId: 'd-000001' })).toMatchObject({ target: HOME_TARGET, seq: 1 });
  });

  it('requires an exact well-formed target before any outbound request for each existing-resource mutation', async () => {
    const { tools: t, seen, writes } = tools();
    const malformed = [undefined, null, {}, 'by-name', { ...HOME_TARGET, incarnation: '' }, { ...HOME_TARGET, accessVersion: 0 },
      { ...HOME_TARGET, accessVersion: 1.5 }, { ...HOME_TARGET, accessVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...HOME_TARGET, scopeId: 'common' }];
    for (const name of ['create_draft', 'edit_draft', 'save_draft', 'publish_page', 'discard_draft']) {
      for (const target of malformed) await expect(call(t, name, { site: 'shop', name: 'home', target, draftId: 'd-000001', seq: 1,
        ops: [{ op: 'meta', meta: { title: 'Changed' } }], page: { id: 'home', children: [] } })).rejects.toThrow('target');
    }
    expect(seen).toHaveLength(0);
    expect(writes).toEqual([]);
  });

  it('refuses stale resource, incarnation and access versions before any write without adopting a fresh tuple', async () => {
    const { tools: t, drafts, writes, reach } = tools();
    await call(t, 'create_draft', { site: 'shop', name: 'home', target: HOME_TARGET });
    const stored = structuredClone([...drafts]);
    const before = writes.length;
    for (const target of [{ ...HOME_TARGET, resourceId: 'another-resource' }, { ...HOME_TARGET, incarnation: 'old-incarnation' }, { ...HOME_TARGET, accessVersion: 2 }]) {
      for (const name of ['create_draft', 'edit_draft', 'save_draft', 'publish_page', 'discard_draft']) await expect(call(t, name,
        { site: 'shop', name: 'home', target, draftId: 'd-000001', seq: 1, ops: [{ op: 'meta', meta: { title: 'Changed' } }], page: { id: 'home', children: [] } })).rejects.toThrow('CONFLICT');
    }
    for (const target of [undefined, { ...HOME_TARGET, incarnation: '' }]) {
      const rejected = await reach.fetch(new Request(`https://shop.mosetta.app/api/server-action/${CONTENT}/savePageDraft`, { method: 'POST',
        headers: { authorization: 'Bearer site-owner-pass', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'home', draftId: 'd-000001', target, page: { seq: 2 } }) }));
      expect(await rejected.json()).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }
    expect([...drafts]).toEqual(stored);
    expect(writes).toHaveLength(before);
  });

  it('keeps the supplied target fenced when ownership changes between the draft read and save', async () => {
    const site = fakeSite('site-owner-pass');
    const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    await call(t, 'create_draft', { site: 'shop', name: 'home', target: HOME_TARGET });
    const original = site.reach.fetch.bind(site.reach);
    site.reach.fetch = request => {
      if (request.url.endsWith('/savePageDraft')) site.targets.set('pages/home', { ...HOME_TARGET, accessVersion: 2 });
      return original(request);
    };
    const stored = structuredClone([...site.drafts]);
    await expect(call(t, 'edit_draft', { site: 'shop', name: 'home', target: HOME_TARGET, draftId: 'd-000001', seq: 1,
      ops: [{ op: 'meta', meta: { title: 'Changed' } }] })).rejects.toThrow('CONFLICT');
    const saved = site.seen.find(request => request.url.endsWith('/savePageDraft'))!;
    expect(await saved.json()).toMatchObject({ target: HOME_TARGET });
    expect([...site.drafts]).toEqual(stored);
    expect(site.writes).toEqual(['createPageDraft']);
  });

  it('forks, publishes and discards with no implicit content read', async () => {
    const site = fakeSite('site-owner-pass', { readAllowed: false });
    const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    const fork = await call(t, 'create_draft', { site: 'shop', name: 'home', target: HOME_TARGET });
    expect(fork).toEqual({ name: 'home', target: HOME_TARGET, draftId: 'd-000001' });
    expect(await call(t, 'publish_page', { site: 'shop', name: 'home', target: HOME_TARGET, draftId: 'd-000001' }))
      .toEqual({ name: 'home', target: HOME_TARGET, live: 3 });
    await call(t, 'create_draft', { site: 'shop', name: 'home', target: HOME_TARGET });
    expect(await call(t, 'discard_draft', { site: 'shop', name: 'home', target: HOME_TARGET, draftId: 'd-000001' }))
      .toEqual({ name: 'home', target: HOME_TARGET, discarded: 'd-000001' });
    expect(site.seen.every(request => !/loadPage|preview/.test(request.url))).toBe(true);
    expect(site.writes).toEqual(['createPageDraft', 'publishPage', 'createPageDraft', 'discardPageDraft']);
  });

  it('returns the new prefab identity through explicit read, edit, replacement and publish', async () => {
    const { tools: t, targets } = tools();
    const made = await call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'managedCard', children: [] }) as { target: IContentMutationTarget; draftId: string };
    expect(made.target).toEqual(targets.get('prefabs/managedCard'));
    const read = await call(t, 'read_page', { site: 'shop', name: 'managedCard', kind: 'prefabs', draftId: made.draftId, full: true }) as { target: IContentMutationTarget; page: Record<string, unknown> };
    expect(read.target).toEqual(made.target);
    expect(await call(t, 'edit_draft', { site: 'shop', name: 'managedCard', kind: 'prefabs', target: read.target, draftId: made.draftId, seq: 1,
      ops: [{ op: 'meta', meta: { title: 'Card' } }] })).toMatchObject({ target: made.target, seq: 2 });
    expect(await call(t, 'save_draft', { site: 'shop', name: 'managedCard', kind: 'prefabs', target: read.target, draftId: made.draftId, seq: 2, page: read.page }))
      .toMatchObject({ target: made.target, seq: 3 });
    expect(await call(t, 'publish_page', { site: 'shop', name: 'managedCard', kind: 'prefabs', target: read.target, draftId: made.draftId }))
      .toEqual({ name: 'managedCard', target: made.target, live: 3 });
    const page = await call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'managed', pattern: '/managed' }) as { target: IContentMutationTarget };
    expect(page.target).toEqual(targets.get('pages/managed'));
  });

  it('a draft round: open, edit by operations over the seq read, refused over a stale one, replace, publish', async () => {
    const { tools: t, drafts } = tools();
    const opened = await call(t, 'create_draft', { site: 'shop', target: HOME_TARGET, name: 'home' }) as { draftId: string; target: IContentMutationTarget };
    expect(opened).toEqual({ name: 'home', target: HOME_TARGET, draftId: 'd-000001' });
    const openedPage = await call(t, 'read_page', { site: 'shop', name: 'home', draftId: opened.draftId }) as { seq: number; preview: string; outline: string };
    expect(openedPage, 'a preview anybody can open for a day').toMatchObject({ seq: 1, preview: 'https://shop.mosetta.app/?previewToken=home.d-000001&previewGrant=g24' });
    expect(openedPage.outline).toContain('home  shop/page');

    const hello = { reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: 'Hi' } };
    const edited = await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 1, ops: [{ op: 'insert', parent: 'home', block: hello }, { op: 'meta', meta: { title: 'Home' } }] });
    expect(edited).toMatchObject({ seq: 2, done: ['insert node-1 into home', 'meta title'] });
    let stored = drafts.get('home/d-000001')!;
    expect(stored).toMatchObject({ seq: 2, createdAt: '2026-10-15T00:00:00Z', title: 'quiet otter', baseRev: 2, meta: { title: 'Home' }, children: [{ id: 'node-1', settings: { text: 'Hi' } }] });
    expect(stored.history, 'the whole edit is one step the workbench can undo').toHaveLength(1);
    expect((stored.history as { before: { children: unknown[] } }[])[0].before.children).toEqual([]);

    await expect(call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 1, ops: [{ op: 'remove', node: 'node-1' }] }), 'somebody saved after seq 1').rejects.toThrow('CONFLICT');
    await expect(call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 2, ops: [{ op: 'remove', node: 'node-1' }, { op: 'remove', node: 'nope' }] }), 'all or none').rejects.toThrow('ops[1]: no block nope');
    expect(drafts.get('home/d-000001')!.seq, 'nothing was saved').toBe(2);

    const read = await call(t, 'read_page', { site: 'shop', name: 'home', draftId: 'd-000001', full: true }) as { seq: number; page: Record<string, unknown> };
    expect(read).toMatchObject({ seq: 2, page: { children: [{ id: 'node-1' }] } });
    expect(read.page, 'the page as a model edits it carries no working fields').not.toHaveProperty('history');
    expect(await call(t, 'save_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 2, page: { ...read.page, children: [] } })).toMatchObject({ seq: 3 });
    stored = drafts.get('home/d-000001')!;
    expect(stored.history, 'a replacement is a step of the history too, the earlier ones kept').toHaveLength(2);
    expect(await call(t, 'share_preview', { site: 'shop', name: 'home', draftId: 'd-000001', hours: 168 }), 'a week-long link for somebody else').toEqual({ name: 'home', draftId: 'd-000001', url: 'https://shop.mosetta.app/?previewToken=home.d-000001&previewGrant=g168', expiresAt: '2026-10-16T00:00:00.000Z' });
    await expect(call(t, 'share_preview', { site: 'shop', name: 'home', draftId: 'd-000001', hours: 169 })).rejects.toThrow('a week');
    expect(await call(t, 'publish_page', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001' })).toEqual({ name: 'home', target: HOME_TARGET, live: 3 });
  });

  it('a page is read as an outline, a block whole with its references resolved', async () => {
    const { tools: t, drafts } = tools();
    await call(t, 'create_draft', { site: 'shop', target: HOME_TARGET, name: 'home' });
    await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 1, ops: [
      { op: 'insert', parent: 'home', block: { id: 'words', reference: '@mosetta/i18n-kit@0.0.1/i18n', settings: { defaultLanguage: 'en', values: { t1: { en: 'Hello', ru: 'Привет' } } } } },
      { op: 'insert', parent: 'home', block: { id: 'title', reference: '@mosetta/ui-kit-react@0.0.2/heading', settings: { text: { $ref: 'i18n/t1' }, level: 1 } } },
    ] });
    const outline = await call(t, 'read_page', { site: 'shop', name: 'home', draftId: 'd-000001' }) as { outline: string; blocks: number };
    expect(outline.blocks).toBe(3);
    expect(outline.outline).toContain('title  @mosetta/ui-kit-react/heading  text→i18n/t1 "Hello" [en ru] @ words › values.t1  level=1');
    const branch = await call(t, 'read_node', { site: 'shop', name: 'home', draftId: 'd-000001', node: 'title' });
    expect(branch).toMatchObject({ node: { id: 'title' }, refs: [{ setting: 'text', ref: 'i18n/t1', at: { node: 'words', path: ['values', 't1'] }, value: { en: 'Hello', ru: 'Привет' } }] });
    // the words change in every language at once, through the path the outline showed
    await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 2, ops: [{ op: 'set', node: 'words', path: ['values', 't1'], value: { en: 'Hi', ru: 'Привет!' } }] });
    expect(drafts.get('home/d-000001')).toMatchObject({ children: [{ id: 'words', settings: { values: { t1: { en: 'Hi', ru: 'Привет!' } } } }, { id: 'title', settings: { text: { $ref: 'i18n/t1' } } }] });
  });

  it('a new page starts on the site\'s own page root, as the editor\'s does, rendered on the server', async () => {
    const { tools: t, drafts } = tools();
    expect(await call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'about', pattern: '/about', meta: { title: 'About' } })).toMatchObject({ draftId: 'd-000002', seq: 1, preview: 'https://shop.mosetta.app/about?previewToken=about.d-000002&previewGrant=g24' });
    expect(drafts.get('about/d-000002')).toMatchObject({ id: 'about', reference: 'shop@1.0.0/page', pattern: '/about', ssr: true, meta: { title: 'About' }, children: [] });
    await expect(call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'About Us', pattern: '/x' })).rejects.toThrow('name');
    await expect(call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'x', pattern: 'no-slash' })).rejects.toThrow('pattern');
  });

  it('a new prefab: its blocks, ids made where not given, its open fields — and how to place it once published', async () => {
    const { tools: t, drafts } = tools();
    const made = await call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'contactCard', children: [
      { id: 'card', reference: '@mosetta/ui-kit-react@0.0.4/card', children: [
        { id: 'heading', reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: 'Call us' } },
        { reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: '+1 555' } },
      ] },
    ], fields: [{ node: 'heading', setting: 'text', label: 'Heading' }] }) as Record<string, string>;
    expect(made).toMatchObject({ name: 'contactCard', draftId: 'd-000002', seq: 1, reference: 'shop@live/contactCard/prefab', preview: 'https://shop.mosetta.app/?previewToken=prefab.contactCard.d-000002&previewGrant=g24' });
    expect(made.outline).toContain('open fields heading.text "Heading"');
    expect(made.placing).toContain('"fields"');
    expect(drafts.get('contactCard/d-000002')).toMatchObject({
      id: 'contactCard', reference: 'shop@1.0.0/page', pattern: '/',
      children: [{ id: 'card', children: [{ id: 'heading' }, { id: 'node-1' }] }],
      fields: [{ node: 'heading', setting: 'text', label: 'Heading' }],
    });

    await expect(call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'framed', children: [{ id: 'inner', reference: 'shop@live/theme/prefab' }] }), 'one level deep').rejects.toThrow('a prefab holds no other prefab');
    await expect(call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'x', children: [{ id: 'a', reference: '@mosetta/ui-kit-react@0.0.10/text' }], fields: [{ node: 'nope', setting: 'text' }] })).rejects.toThrow('no block nope');
    await expect(call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'x', children: [{ id: 'a', reference: '@mosetta/ui-kit-react@0.0.10/text' }], fields: [{ node: 'x', setting: 'text' }] }), 'the root is not placed').rejects.toThrow('root');
    await expect(call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'x', children: [{ id: 'a', reference: '@mosetta/ui-kit-react@0.0.10/text' }], fields: [{ node: 'a', setting: 'text' }, { node: 'a', setting: 'text' }] })).rejects.toThrow('twice');
  });

  it('a prefab\'s open fields change by an edit of its draft; one of a block taken out goes with it; a page has none', async () => {
    const { tools: t, drafts } = tools();
    await call(t, 'create_prefab', { site: 'shop', scopeId: 'common', name: 'banner', children: [
      { id: 'title', reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: 'Sale' } },
      { id: 'note', reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: 'Today' } },
    ] });
    const edited = await call(t, 'edit_draft', { site: 'shop', target: BANNER_TARGET, name: 'banner', kind: 'prefabs', draftId: 'd-000002', seq: 1, ops: [{ op: 'fields', fields: [{ node: 'title', setting: 'text' }, { node: 'note', setting: 'text', label: 'Note' }] }] });
    expect(edited).toMatchObject({ seq: 2, done: ['fields title.text, note.text'] });
    expect(drafts.get('banner/d-000002')).toMatchObject({ fields: [{ node: 'title', setting: 'text', label: 'text' }, { node: 'note', setting: 'text', label: 'Note' }] });
    const removed = await call(t, 'edit_draft', { site: 'shop', target: BANNER_TARGET, name: 'banner', kind: 'prefabs', draftId: 'd-000002', seq: 2, ops: [{ op: 'remove', node: 'note' }] });
    expect(removed).toMatchObject({ done: ['remove note', 'fields dropped with their blocks: note.text'] });
    expect(drafts.get('banner/d-000002')!.fields).toEqual([{ node: 'title', setting: 'text', label: 'text' }]);
    await expect(call(t, 'edit_draft', { site: 'shop', target: BANNER_TARGET, name: 'banner', kind: 'prefabs', draftId: 'd-000002', seq: 3, ops: [{ op: 'route', pattern: '/x' }] })).rejects.toThrow('a prefab has no route');

    await call(t, 'create_draft', { site: 'shop', target: HOME_TARGET, name: 'home' });
    await expect(call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 1, ops: [{ op: 'fields', fields: [] }] })).rejects.toThrow('a page has no open fields');
  });

  it('a new page starts from the site\'s preset — the editor\'s own rule, asked for unless the call says no', async () => {
    const site = fakeSite('site-owner-pass', { started: 'pagePreset' });
    const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    const asked = () => site.seen.filter((r) => r.url.endsWith('/createPage')).map(async (r) => ((await r.json()) as { preset?: unknown }).preset);
    expect(await call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'about', pattern: '/about' })).toMatchObject({ started: expect.stringContaining('prefab pagePreset') as string });
    expect(await call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'bare', pattern: '/bare', preset: false })).not.toHaveProperty('started');
    expect(await Promise.all(asked())).toEqual([true, false]);
    const homeOnly = McpContentToolset.forReach(fakeSite('site-owner-pass', { started: 'home' }).reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    expect(await call(homeOnly, 'create_page', { site: 'shop', scopeId: 'common', name: 'team', pattern: '/team' })).toMatchObject({ started: expect.stringContaining('frame of its home page') as string });
  });

  it('blocks at their latest, none of a tool\'s own or of a disconnected distribution; the site\'s published prefabs by its namespace', async () => {
    const { tools: t } = tools();
    expect(await call(t, 'list_blocks', { site: 'shop' })).toEqual({
      blocks: [{ reference: '@mosetta/ui-kit-react@0.0.10/text', distribution: '@mosetta/ui-kit-react', name: 'text', about: 'A paragraph of words', documented: true }],
      roots: ['@mosetta/editor@0.0.13/page', 'shop@1.0.0/page'],
      prefabs: [
        { reference: 'shop@live/theme/prefab', of: 'this site', fields: [{ node: 'title', setting: 'text', label: 'Title' }], frame: expect.stringContaining('outlet') as string },
        { reference: '@mosetta/ui-kit-react@live/card/prefab', of: '@mosetta/ui-kit-react' },
      ],
      distributions: [{ namespace: '@mosetta/ui-kit-react', version: '0.0.10', title: 'UI' }],
    });
  });
});

describe('what blocks take', () => {
  const owner = { id: 'u_octocat', via: 'github', login: 'Octocat' };
  const tools = () => McpContentToolset.forReach(fakeSite('site-owner-pass').reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
  const OLD_TEXT = '@mosetta/ui-kit-react@0.0.9/text';

  it('the blocks come with a line on each; describe_block gives a block\'s page and settings — its newest version\'s where its own has none', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(url);
      return Promise.resolve(url.endsWith('/doc.md') ? new Response('# Text\n\nA paragraph of words.\n') : new Response('no', { status: 404 }));
    });
    try {
      const t = tools();
      const listed = await call(t, 'list_blocks', { site: 'shop' }) as { blocks: { name: string; about?: string }[] };
      expect(listed.blocks.find((b) => b.name === 'text')).toMatchObject({ about: 'A paragraph of words' });
      expect(await call(t, 'describe_block', { site: 'shop', reference: '@mosetta/ui-kit-react/text' })).toEqual({ reference: '@mosetta/ui-kit-react@0.0.10/text', doc: '# Text\n\nA paragraph of words.\n', settings: TEXT_SETTINGS });
      expect(fetched).toEqual(['https://cdn.example/@mosetta/ui-kit-react@0.0.10/text/doc.md']);
      expect(await call(t, 'describe_block', { site: 'shop', reference: OLD_TEXT }), 'an older version without a page of its own: the settings only').toEqual({ reference: OLD_TEXT, settings: TEXT_SETTINGS, note: expect.stringContaining('version 0.0.10') as string });
      await expect(call(t, 'describe_block', { site: 'shop', reference: '@mosetta/ui-kit-react/carousel' })).rejects.toThrow('no block @mosetta/ui-kit-react/carousel');
      await expect(call(t, 'describe_block', { site: 'shop', reference: '@mosetta/blog-kit@0.0.1/list' })).rejects.toThrow('describes no settings and has no page');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a write is checked against the blocks\' schemas: saved, and what does not fit is named — once, by the write that made it', async () => {
    const t = tools();
    const made = await call(t, 'create_page', { site: 'shop', scopeId: 'common', name: 'about', pattern: '/about', children: [{ id: 'intro', reference: OLD_TEXT, settings: { text: 'Hi', tone: 'loud' }, children: [] }] }) as Record<string, unknown>;
    expect(made.settingsIssues).toEqual(['intro (@mosetta/ui-kit-react/text) › tone: must be one of "default", "muted", not "loud" (checked by version 0.0.10)']);
    await call(t, 'create_draft', { site: 'shop', target: HOME_TARGET, name: 'home' });
    const inserted = await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 1, ops: [
      { op: 'insert', parent: 'home', block: { id: 'lead', reference: '@mosetta/ui-kit-react@0.0.10/text', settings: { text: { $ref: 'i18n/t1' }, tone: 'muted', badge: 'new' } } },
    ] }) as Record<string, unknown>;
    expect(inserted.settingsIssues).toEqual(['lead (@mosetta/ui-kit-react/text) › badge: is no setting here — there are: text, tone']);
    // an edit elsewhere does not repeat what was already wrong; the one that fixes it says nothing
    const other = await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 2, ops: [{ op: 'meta', meta: { title: 'Home' } }] }) as Record<string, unknown>;
    expect(other).not.toHaveProperty('settingsIssues');
    const fixed = await call(t, 'edit_draft', { site: 'shop', target: HOME_TARGET, name: 'home', draftId: 'd-000001', seq: 3, ops: [{ op: 'unset', node: 'lead', path: ['badge'] }] }) as Record<string, unknown>;
    expect(fixed).not.toHaveProperty('settingsIssues');
  });
});

describe('copying an image in', () => {
  afterEach(() => vi.unstubAllGlobals());
  const owner = { id: 'u_octocat', via: 'github', login: 'Octocat' };

  it('fetched, signed for by the site, PUT where the site said; one that names no length is cut off past 20 MB', async () => {
    const puts: { url: string; headers: Headers; size: number }[] = [];
    let chunks = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://img.example/cat.png') return Promise.resolve(new Response(new Uint8Array(1234), { headers: { 'content-type': 'image/png' } }));
      if (url === 'https://img.example/endless') return Promise.resolve(new Response(endless, { headers: { 'content-type': 'image/png' } }));
      if (url === 'https://r2.example/put') {
        puts.push({ url, headers: new Headers(init?.headers), size: (init?.body as ArrayBuffer | undefined)?.byteLength ?? 0 });
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.resolve(new Response('?', { status: 404 }));
    });
    const site = fakeSite('site-owner-pass');
    const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    expect(await call(t, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'https://img.example/cat.png' })).toEqual({ reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222', resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222', type: 'image/png', size: 1234 });
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ size: 1234 });
    expect(puts[0].headers.get('content-type')).toBe('image/png');
    const signed = site.seen.find((r) => r.url.endsWith('/__mosetta__/media/upload'))!;
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(1234)))].map((one) => one.toString(16).padStart(2, '0')).join('');
    expect(await signed.json()).toEqual({ scopeId: 'common', name: 'cat.png', type: 'image/png', size: 1234, sha256 });
    const finalized = site.seen.find((r) => r.url.endsWith('/__mosetta__/media/complete'))!;
    expect(await finalized.json()).toEqual({ ticket: 'a'.repeat(64) });

    await expect(call(t, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'https://img.example/endless' })).rejects.toThrow('more than 20 MB');
    expect(chunks, 'reading stopped at the limit').toBeLessThan(24);
    await expect(call(t, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'file:///etc/passwd' })).rejects.toThrow('source');
  });
});

describe('looking at a page', () => {
  afterEach(() => vi.unstubAllGlobals());
  const owner = { id: 'u_octocat', via: 'github', login: 'Octocat' };
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

  function looking(answer: (options: Record<string, unknown>) => Response = () => new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })) {
    const shots: Record<string, unknown>[] = [];
    const puts: number[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : input.toString()) === 'https://r2.example/put') puts.push((init?.body as ArrayBuffer | undefined)?.byteLength ?? 0);
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const browser: IBrowserBinding = {
      quickAction(action, options) {
        expect(action).toBe('screenshot');
        shots.push(options);
        return Promise.resolve(answer(options));
      },
    };
    const site = fakeSite('site-owner-pass');
    const t = McpContentToolset.forReach({ ...site.reach, browser }, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    return { t, shots, puts, site };
  }

  it('publishes a saved media target separately without reading the asset or resending bytes', async () => {
    const site = fakeSite('site-owner-pass'); const t = McpContentToolset.forReach(site.reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    const target = { resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222' };
    expect(await call(t, 'publish_media', { site: 'shop', ...target })).toEqual({ url: 'https://cdn.example/media/published.png' });
    const requests = site.seen.filter(request => new URL(request.url).pathname.startsWith('/__mosetta__/media/')); expect(requests).toHaveLength(1); expect(new URL(requests[0].url).pathname).toBe('/__mosetta__/media/publish'); expect(await requests[0].json()).toEqual(target);
  });
  it('a page of any site: its first screen and the whole page small, kept in the site\'s media, shown to the model as pictures', async () => {
    const { t, shots, puts, site } = looking();
    const result = await call(t, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://blog.example/post' }) as Record<string | symbol, unknown>;
    expect((result[PICTURES] as unknown[]).length).toBe(2);
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      page: 'https://blog.example/post',
      device: 'desktop',
      pictures: [
        { caption: 'the first screen (desktop, 1280×800)', reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222' },
        { caption: 'the whole page, small (1280 px wide shown at 512)', reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222' },
      ],
    });
    expect(shots).toEqual([
      expect.objectContaining({ url: 'https://blog.example/post', viewport: { width: 1280, height: 800, deviceScaleFactor: 1 }, screenshotOptions: { type: 'jpeg', quality: 70 } }),
      expect.objectContaining({ viewport: { width: 1280, height: 800, deviceScaleFactor: 0.4 }, screenshotOptions: { type: 'jpeg', quality: 60, fullPage: true } }),
    ]);
    expect(puts).toEqual([JPEG.byteLength, JPEG.byteLength]);
    const kept = await Promise.all(site.seen.filter((r) => r.url.endsWith('/__mosetta__/media/upload')).map((r) => r.json() as Promise<{ name: string; type: string }>));
    expect(kept.map((k) => k.type)).toEqual(['image/jpeg', 'image/jpeg']);
    expect(kept.map((one) => one.name).sort()).toEqual([expect.stringMatching(/^look-[0-9a-f]{8}-1\.jpg$/), expect.stringMatching(/^look-[0-9a-f]{8}-2\.jpg$/)]);

    // over MCP the pictures themselves travel with the answer
    const { post } = await server(() => t);
    const res = await post(rpc(1, 'tools/call', { name: 'look_at_page', arguments: { site: 'shop', scopeId: 'common', url: 'https://blog.example/post' } }));
    const { content } = ((await res.json()) as { result: { content: { type: string; text?: string; data?: string; mimeType?: string }[] } }).result;
    expect(content.map((c) => c.type)).toEqual(['text', 'image', 'image']);
    expect(content[1]).toEqual({ type: 'image', data: btoa(String.fromCharCode(...JPEG)), mimeType: 'image/jpeg' });
    expect(content[0].text, 'the words name the pictures, the bytes go as pictures').not.toContain('bytes');
  });

  it('a page of this site through a short shared link — a draft as it will look, the live page by its revision', async () => {
    const { t, shots, site } = looking();
    await call(t, 'create_draft', { site: 'shop', scopeId: 'common', target: HOME_TARGET, name: 'home' });
    const draft = await call(t, 'look_at_page', { site: 'shop', scopeId: 'common', name: 'home', draftId: 'd-000001', device: 'mobile' }) as Record<string, unknown>;
    expect(draft).toMatchObject({ page: 'https://shop.mosetta.app/ (draft d-000001)', device: 'mobile' });
    expect(draft.pictures).toEqual([{ caption: 'the first screen (mobile, 390×844)', reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222' }]);
    expect(shots[0]).toMatchObject({ url: 'https://shop.mosetta.app/?previewToken=home.d-000001&previewGrant=g1', viewport: { width: 390, height: 844, deviceScaleFactor: 2 } });
    expect(await call(t, 'look_at_page', { site: 'shop', scopeId: 'common', name: 'home', screen: 3 })).toMatchObject({
      page: 'https://shop.mosetta.app/ (live, revision 2)',
      pictures: [{ caption: 'screen 3 (desktop, 1280×800), from 1600 px down' }],
    });
    expect(shots[1]).toMatchObject({ url: 'https://shop.mosetta.app/?previewToken=home.r2&previewGrant=g1', screenshotOptions: { clip: { x: 0, y: 1600, width: 1280, height: 800 }, captureBeyondViewport: true } });
    const shares = await Promise.all(site.seen.filter((r) => r.url.endsWith('/__mosetta__/preview/share')).map((r) => r.json()));
    // Preview reads remain explicit; looking asks for an hour.
    expect(shares).toEqual([{ previewToken: 'home.d-000001', path: '/', hours: 1 }, { previewToken: 'home.r2', path: '/', hours: 1 }]);

    // the live page with a block of a palette's draft: the link carries the look too
    expect(await call(t, 'look_at_page', { site: 'shop', scopeId: 'common', name: 'home', override: 'shop.card:12' })).toMatchObject({ page: 'https://shop.mosetta.app/ (live, revision 2, draft blocks shop.card:12)' });
    const looked = await site.seen.filter((r) => r.url.endsWith('/__mosetta__/preview/share')).at(-1)!.json();
    expect(looked).toEqual({ previewToken: 'home.r2', path: '/', hours: 1, previewOverride: 'shop.card:12' });
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', name: 'home', override: 'shop.card' })).rejects.toThrow('override');
  });

  it('refused: both a page and an address or neither, a route with parameters and no address, a page the browser cannot open', async () => {
    const { t } = looking(() => new Response(JSON.stringify({ errors: [{ message: 'Navigation timeout' }] }), { status: 422, headers: { 'content-type': 'application/json' } }));
    await expect(call(t, 'look_at_page', { site: 'shop' })).rejects.toThrow('one of them');
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://x.example/', name: 'home' })).rejects.toThrow('one of them');
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', name: 'home', path: '/blog/{slug}' })).rejects.toThrow('has parameters');
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://x.example/', device: 'watch' })).rejects.toThrow('device');
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://x.example/' })).rejects.toThrow(/could not photograph https:\/\/x\.example\/: 422 .*Navigation timeout/);
    // a model that fills every property, the ones it does not mean left empty, is understood
    await expect(call(t, 'look_at_page', { site: 'shop', scopeId: 'common', url: '', name: 'home', draftId: '', path: null, device: 'desktop', screen: 1 })).rejects.toThrow('could not photograph https://shop.mosetta.app/');
    // no browser, no eyes
    expect(McpContentToolset.forReach(fakeSite('site-owner-pass').reach, owner, {}).tools().some((tool) => tool.name === 'look_at_page')).toBe(false);
  });

  it('blocks SSRF targets, invalid scopes, non-members, and read-only callers before browser capture or public media fetch', async () => {
    let browserCalls = 0;
    let publicFetchCalls = 0;
    const browser: IBrowserBinding = {
      quickAction: () => {
        browserCalls += 1;
        return Promise.resolve(new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }));
      },
    };
    const base = fakeSite('site-owner-pass');
    const reach: ISiteReach = {
      ...base.reach,
      browser,
      publicFetch: () => {
        publicFetchCalls += 1;
        return Promise.resolve(new Response(new Uint8Array(16), { headers: { 'content-type': 'image/png' } }));
      },
    };
    const ownerTools = McpContentToolset.forReach(reach, owner, { authorization: 'Bearer site-owner-pass' }).tools();

    // Invalid scopeId must fail before any browser capture or public fetch.
    await expect(call(ownerTools, 'look_at_page', {
      site: 'shop',
      scopeId: 'INVALID SPACE SCOPE!!',
      url: 'https://blog.example/post',
    })).rejects.toThrow(McpToolError);
    await expect(call(ownerTools, 'upload_media_from_url', {
      site: 'shop',
      scopeId: 'INVALID SPACE SCOPE!!',
      source: 'https://img.example/big.png',
    })).rejects.toThrow(McpToolError);

    // Internal / loopback / metadata / Docker SSRF URLs must fail before any browser capture or public fetch.
    for (const ssrfUrl of [
      'http://127.0.0.1:8080/internal-admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/secret',
      'http://100.64.0.1/cgnat',
      'http://[::1]:8080/',
      'http://sqld:8080/',
    ]) {
      await expect(call(ownerTools, 'look_at_page', { site: 'shop', scopeId: 'common', url: ssrfUrl })).rejects.toThrow(McpToolError);
      await expect(call(ownerTools, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: ssrfUrl })).rejects.toThrow(McpToolError);
    }

    // Non-member (403 on site) and nonexistent site (404) must fail before browser capture or public fetch.
    const outsiderTools = McpContentToolset.forReach(reach, { id: 'u_eve', via: 'github', login: 'eve' }, { authorization: 'Bearer wrong' }).tools();
    await expect(call(outsiderTools, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://blog.example/post' })).rejects.toThrow(McpToolError);
    await expect(call(outsiderTools, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'https://img.example/big.png' })).rejects.toThrow(McpToolError);
    await expect(call(ownerTools, 'look_at_page', { site: 'nonexistent', scopeId: 'common', url: 'https://blog.example/post' })).rejects.toThrow(McpToolError);
    await expect(call(ownerTools, 'upload_media_from_url', { site: 'nonexistent', scopeId: 'common', source: 'https://img.example/big.png' })).rejects.toThrow(McpToolError);

    // Read-only member and editor of another scope must fail before browser capture or public fetch.
    const scopedReach = (may: readonly { projectId: string; permission: string; scopeId: string }[]): ISiteReach => ({
      ...reach,
      fetch: (request) => {
        if (new URL(request.url).pathname === '/__mosetta__/project') {
          return Promise.resolve(Response.json({ editor: true, may, capabilities: {} }));
        }
        return reach.fetch(request);
      },
    });
    const readerTools = McpContentToolset.forReach(
      scopedReach([{ projectId: 'p-shop', permission: 'content.read', scopeId: 'common' }]),
      owner,
      { authorization: 'Bearer site-owner-pass' },
    ).tools();
    await expect(call(readerTools, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://blog.example/post' })).rejects.toThrow('cannot edit content');
    await expect(call(readerTools, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'https://img.example/big.png' })).rejects.toThrow('cannot edit content');

    const otherScopeTools = McpContentToolset.forReach(
      scopedReach([{ projectId: 'p-shop', permission: 'content.edit', scopeId: 'blog' }]),
      owner,
      { authorization: 'Bearer site-owner-pass' },
    ).tools();
    await expect(call(otherScopeTools, 'look_at_page', { site: 'shop', scopeId: 'common', url: 'https://blog.example/post' })).rejects.toThrow('cannot edit content');
    await expect(call(otherScopeTools, 'upload_media_from_url', { site: 'shop', scopeId: 'common', source: 'https://img.example/big.png' })).rejects.toThrow('cannot edit content');

    expect(browserCalls).toBe(0);
    expect(publicFetchCalls).toBe(0);

    // McpMemoryToolset backed by McpSiteCaller rejects path/query injection before any site request.
    const memorySite = fakeSite('site-owner-pass');
    const memoryTools = new McpMemoryToolset(
      new McpSiteCaller(memorySite.reach, owner, { authorization: 'Bearer site-owner-pass' }).asCallback(),
      memorySite.reach.contentModule,
    ).tools();
    await expect(call(memoryTools, 'read_notes', {
      site: 'shop.mosetta.app/__mosetta__/preview/share?x=1#',
    })).rejects.toThrow(McpToolError);
    expect(memorySite.seen).toHaveLength(0);

    // Redirects that resolve to internal addresses are rejected after fetchPublic too.
    let bodyCanceled = false;
    const redirectResponse = (finalUrl: string, contentType: string): Response => {
      const res = new Response(new ReadableStream({
        cancel() {
          bodyCanceled = true;
        },
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      }), { status: 200, headers: { 'content-type': contentType } });
      Object.defineProperty(res, 'url', { value: finalUrl });
      return res;
    };
    const redirectTools = McpContentToolset.forReach({
      ...base.reach,
      publicFetch: () => Promise.resolve(redirectResponse('http://127.0.0.1:8080/internal', 'image/png')),
    }, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    await expect(call(redirectTools, 'upload_media_from_url', {
      site: 'shop',
      scopeId: 'common',
      source: 'https://img.example/redirect.png',
    })).rejects.toThrow(McpToolError);
    expect(bodyCanceled).toBe(true);

    bodyCanceled = false;
    const redirectHtmlTools = McpContentToolset.forReach({
      ...base.reach,
      publicFetch: () => Promise.resolve(redirectResponse('http://169.254.169.254/latest/meta-data/', 'text/html')),
    }, owner, { authorization: 'Bearer site-owner-pass' }).tools();
    await expect(call(redirectHtmlTools, 'read_web_page', {
      url: 'https://blog.example/redirect',
    })).rejects.toThrow(McpToolError);
    expect(bodyCanceled).toBe(true);
  });
});

describe('the editor the tools call', () => {
  it('the content module of the newest editor the platform\'s catalog lists, read once a minute', async () => {
    const storeIndex = { version: 1, palettes: { '@mosetta/editor': { latest: '0.0.13', versions: ['0.0.9', '0.0.12', '0.0.13'] } } };
    expect(McpSiteCaller.editorContentModuleOf(storeIndex)).toBe(CONTENT);
    expect(McpSiteCaller.editorContentModuleOf({ version: 1, palettes: {} })).toBeNull();
    let reads = 0;
    const latest = McpSiteCaller.latestEditorContent('https://code.example/projects/platform', (url) => {
      reads++;
      expect(url).toBe('https://code.example/projects/platform/index.json');
      return Promise.resolve(new Response(JSON.stringify(storeIndex)));
    });
    expect(await latest()).toBe(CONTENT);
    expect(await latest()).toBe(CONTENT);
    expect(reads).toBe(1);
  });
});
