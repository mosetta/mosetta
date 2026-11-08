// The site's ADDRESSES as the runner serves them: a request finds its address by route (the most
// specific one, its parameters filled); an MCP address lists the actions its tool nodes name — by
// the node's word, else the action's own word for itself as a tool — and calls them through the
// runner's port, as whoever the host vouched for. What is pinned: the route matching, the tools'
// names and schemas, the protocol's answers (401 naming where to sign in, the handshake, a list,
// a call, a refusal as the tool's error, a notification), and the editor's own modules at their
// latest.
import { describe, expect, it } from 'vitest';
import type { IBlueprintManifest } from '../../content/src/roots';
import type { IModuleDescription } from '../../server-action/src/core/core';
import { ledEndpoint, matchEndpoint, resourceMetadataOf, serveMcpEndpoint, serverToolLeadOf, toolsOf } from '../../server/src/siteEndpoints';
import { pageCallerWord } from '../../server/src/siteComposition';
import type { IMatchedEndpoint } from '../../server/src/siteEndpoints';

const CONTENT = '_ns_mosetta-editor_t_server_n_content_v_0_0_68';
const ORDERS = '_ns_shop_t_server_n_orders_v_1_2_0';

const roots: IBlueprintManifest = {
  v: 1,
  pages: {
    home: { root: '_ns_ui_t_component_n_root_v_1', refs: [] },
    mcp: {
      refs: [],
      endpoint: {
        pattern: '/mcp',
        kind: 'mcp',
        settings: { title: 'Shop', instructions: 'A shop.' },
        tools: [
          { id: 't1', module: CONTENT, action: 'toolListPages' },
          { id: 't2', module: ORDERS, action: 'list', name: 'recent_orders', description: 'Orders, newest first' },
          { id: 't3', module: ORDERS, action: 'gone' },
          { id: 't4', module: ORDERS, action: 'refund' },
        ],
      },
    },
    stripe: { refs: [], endpoint: { pattern: '/hooks/stripe', kind: 'handler', module: ORDERS, handler: 'stripeHook' } },
    feed: { refs: [], endpoint: { pattern: '/feed/{lang}', kind: 'handler', module: ORDERS, handler: 'feed' } },
  },
  prefabs: {},
};

const described: Record<string, IModuleDescription> = {
  [CONTENT]: { actions: [{ name: 'toolListPages', description: 'The site\'s pages', input: { type: 'object', properties: {} }, tool: 'list_pages', readOnly: true }], handlers: [] },
  [ORDERS]: {
    actions: [
      { name: 'list', description: 'Orders', input: { type: 'object', properties: { days: { type: 'integer' } } }, tool: 'list' },
      { name: 'refund', description: 'Gives the money back', input: { type: 'string' } },
    ],
    handlers: [],
  },
};

const describe_ = (module: string) => Promise.resolve(described[module] ?? null);

describe('an address found by its route', () => {
  it('the most specific address at the route, its parameters filled; a page\'s route is none', () => {
    expect(matchEndpoint(roots, new URL('https://shop.example/mcp'))?.name).toBe('mcp');
    expect(matchEndpoint(roots, new URL('https://shop.example/feed/ru'))).toMatchObject({ name: 'feed', params: { lang: 'ru' } });
    expect(matchEndpoint(roots, new URL('https://shop.example/'))).toBeNull();
    expect(matchEndpoint({ v: 1, pages: {}, prefabs: {} }, new URL('https://shop.example/mcp'))).toBeNull();
  });

  it('where an assistant learns to sign in: the host\'s metadata of this very route', () => {
    expect(resourceMetadataOf(new URL('https://shop.example/mcp'))).toBe('https://shop.example/.well-known/oauth-protected-resource/mcp');
  });
});

describe('an MCP address\'s tools', () => {
  const entry = matchEndpoint(roots, new URL('https://shop.example/mcp'))!.entry;

  it('named by the node, else by the action\'s word, else by its name; an action the module does not hold is not listed', async () => {
    const tools = await toolsOf(entry, describe_);
    expect(tools.map((t) => t.name)).toEqual(['list_pages', 'recent_orders', 'refund']);
    expect(tools[0]).toMatchObject({ description: 'The site\'s pages', annotations: { readOnlyHint: true }, wrapped: false });
    expect(tools[1]).toMatchObject({ description: 'Orders, newest first' });
  });

  it('an action that takes no object is a tool of one argument, `input`', async () => {
    const refund = (await toolsOf(entry, describe_)).find((t) => t.name === 'refund')!;
    expect(refund.wrapped).toBe(true);
    expect(refund.inputSchema).toEqual({ type: 'object', properties: { input: { type: 'string' } }, required: ['input'] });
  });

  it('two tools that would go by one name: the second is told apart', async () => {
    const twice = { ...entry, tools: [{ id: 'a', module: ORDERS, action: 'list' }, { id: 'b', module: ORDERS, action: 'list' }] };
    expect((await toolsOf(twice, describe_)).map((t) => t.name)).toEqual(['list', 'list_2']);
  });
});

describe('the MCP protocol at an address', () => {
  const matched = matchEndpoint(roots, new URL('https://shop.example/mcp'))!;
  const calls: { module: string; action: string; input: unknown }[] = [];
  const ports = {
    describe: describe_,
    call: (module: string, action: string, input: unknown) => {
      calls.push({ module, action, input });
      if (action === 'refund') return Promise.resolve(Response.json({ ok: false, code: 'CONFLICT', message: 'already refunded' }));
      if (action === 'list') return Promise.resolve(Response.json({ error: { code: 'SERVER_ACTION_FORBIDDEN' } }, { status: 403 }));
      return Promise.resolve(Response.json({ ok: true, pages: ['home'] }));
    },
  };
  const post = (body: unknown, signedIn = true, at: IMatchedEndpoint = matched) => serveMcpEndpoint(new Request('https://shop.example/mcp', { method: 'POST', body: JSON.stringify(body) }), at, ports, signedIn);

  it('nobody signed in: 401, naming where to sign in — unless the address lets anybody in', async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'initialize' }, false);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer resource_metadata="https://shop.example/.well-known/oauth-protected-resource/mcp"');
    const open = { ...matched, entry: { ...matched.entry, settings: { signIn: 'optional' } } };
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, false, open)).status).toBe(200);
  });

  it('the handshake: the revision asked for, the address\'s name and what the assistant is told', async () => {
    const body = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    expect(body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'Shop' }, instructions: 'A shop.', capabilities: { tools: { listChanged: false } } });
    const untitled = { ...matched, entry: { ...matched.entry, settings: {} } };
    const named = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize' }, true, untitled)).json();
    expect(named.result.serverInfo.name, 'no name of its own: the site\'s').toBe('shop.example');
  });

  it('a call goes to the action through the port; a wrapped tool hands over its `input`', async () => {
    calls.length = 0;
    const listed = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_pages', arguments: {} } })).json();
    expect(JSON.parse(listed.result.content[0].text)).toEqual({ ok: true, pages: ['home'] });
    expect(listed.result.isError).toBeUndefined();
    await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'refund', arguments: { input: 'order-7' } } });
    expect(calls).toEqual([{ module: CONTENT, action: 'toolListPages', input: {} }, { module: ORDERS, action: 'refund', input: 'order-7' }]);
  });

  it('a refusal is the tool\'s error, said so the assistant can read why', async () => {
    const refused = await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'refund', arguments: { input: 'x' } } })).json();
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('already refunded');
    const forbidden = await (await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'recent_orders', arguments: {} } })).json();
    expect(forbidden.result).toMatchObject({ isError: true });
    expect(forbidden.result.content[0].text).toMatch(/^this person may not/);
  });

  it('no such tool, no such method: protocol errors; a notification: 202; GET: 405', async () => {
    expect((await (await post({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).json()).error.code).toBe(-32602);
    expect((await (await post({ jsonrpc: '2.0', id: 7, method: 'resources/list' })).json()).error.code).toBe(-32601);
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await serveMcpEndpoint(new Request('https://shop.example/mcp'), matched, ports, true)).status).toBe(405);
  });
});

describe('the editor\'s own modules at their latest', () => {
  const catalog = { '_ns_mosetta-editor_t_distribution_n_mosetta-editor_v_0_0_69': { reference: { type: 'distribution', namespace: 'mosetta-editor' }, internal: true } };
  const privateIds = ['_ns_mosetta-editor_t_server_n_content_v_0_0_68', '_ns_mosetta-editor_t_server_n_content_v_0_0_70', '_ns_mosetta-editor_t_server_n_content_v_0_0_9', ORDERS, '_ns_shop_t_server_n_orders_v_1_3_0'];
  const lead = serverToolLeadOf(catalog, privateIds);

  it('an internal palette\'s module leads to the newest version held; the site\'s own stays as published', () => {
    expect(lead(CONTENT)).toBe('_ns_mosetta-editor_t_server_n_content_v_0_0_70');
    expect(lead(ORDERS)).toBe(ORDERS);
    const led = ledEndpoint(matchEndpoint(roots, new URL('https://shop.example/mcp'))!, lead);
    expect(led.entry.tools?.map((t) => t.module)).toEqual(['_ns_mosetta-editor_t_server_n_content_v_0_0_70', ORDERS, ORDERS, ORDERS]);
  });
});

describe('a page\'s render is told who, never what the person is in the project', () => {
  it('the roles leave; the rest stays; a word that is no caller is nobody', () => {
    expect(JSON.parse(pageCallerWord(JSON.stringify({ via: 'github', login: 'octocat', roles: ['editor'] }))!)).toEqual({ via: 'github', login: 'octocat' });
    const plain = JSON.stringify({ via: 'github', login: 'octocat' });
    expect(pageCallerWord(plain)).toBe(plain);
    expect(pageCallerWord(null)).toBeNull();
    expect(pageCallerWord('{not json')).toBeNull();
  });
});
