// MCP for a handler (`@mosetta/server-action/mcp`): the protocol, and a server whose tools are the
// site's actions. What is pinned: the handshake, a list, a call, a refusal as the tool's error, a
// notification, protocol errors; the site's tools named by the action's word, each name once, an
// action that takes no object wrapped; a call is an ordinary fetch of the action with the
// request's own key; an address may serve only some tools.
import { describe, expect, it } from 'vitest';
import { resourceMetadataOf, serveMcp, signInFirst, siteActionTools, toolIdOf, toolsOfOffers } from '../../server-action/src/mcp/mcp';
import type { IOfferingModule } from '../../server-action/src/mcp/mcp';

const CONTENT = '_ns_mosetta-editor_t_server_n_content_v_0_0_69';
const ORDERS = '_ns_shop_t_server_n_orders_v_1_2_0';

const offers: IOfferingModule[] = [
  { module: CONTENT, actions: [{ name: 'toolListPages', description: 'The site\'s pages', input: { type: 'object', properties: {} }, tool: 'list_pages', readOnly: true }], handlers: [] },
  {
    module: ORDERS,
    actions: [
      { name: 'list', description: 'Orders', input: { type: 'object', properties: { days: { type: 'integer' } } }, tool: 'list' },
      { name: 'refund', description: 'Gives the money back', input: { type: 'string' }, tool: 'list' },
    ],
    handlers: [],
  },
];

describe('the site\'s actions as tools', () => {
  it('named by the action\'s word, each name once; an action that takes no object takes `input`', () => {
    const tools = toolsOfOffers(offers);
    expect(tools.map((t) => t.name)).toEqual(['list_pages', 'list', 'list_2']);
    expect(tools[0]).toMatchObject({ annotations: { readOnlyHint: true }, wrapped: false });
    expect(tools[2]).toMatchObject({ wrapped: true, inputSchema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } });
  });

  it('an address serves only the tools it names, by an id that stays through releases', () => {
    expect(toolIdOf(ORDERS, 'list')).toBe('shop/orders.list');
    expect(toolsOfOffers(offers, ['shop/orders.list']).map((t) => t.name)).toEqual(['list']);
  });
});

describe('MCP over the site\'s actions', () => {
  const seen: { url: string; authorization: string | null; body: string | null }[] = [];
  const fakeFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const headers = new Headers(init?.headers);
    seen.push({ url, authorization: headers.get('authorization'), body: typeof init?.body === 'string' ? init.body : null });
    if (url.endsWith('/api/server-action/')) return Promise.resolve(Response.json({ modules: offers }));
    if (url.endsWith('/refund')) return Promise.resolve(Response.json({ ok: false, code: 'CONFLICT', message: 'already refunded' }));
    if (url.endsWith('/list')) return Promise.resolve(Response.json({ error: { code: 'SERVER_ACTION_FORBIDDEN' } }, { status: 403 }));
    return Promise.resolve(Response.json({ ok: true, pages: ['home'] }));
  }) as typeof fetch;
  const post = (body: unknown) => {
    const request = new Request('https://shop.example/mcp', { method: 'POST', headers: { authorization: 'Bearer msa_key' }, body: JSON.stringify(body) });
    return serveMcp(request, siteActionTools(request, { name: 'Shop', instructions: 'A shop.', fetch: fakeFetch }));
  };

  it('the handshake: the revision asked for, the name and what the assistant is told', async () => {
    const body = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    expect(body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'Shop' }, instructions: 'A shop.', capabilities: { tools: { listChanged: false } } });
  });

  it('a call is an ordinary fetch of the action with the caller\'s own key; a wrapped tool hands over its `input`', async () => {
    seen.length = 0;
    const listed = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_pages', arguments: {} } })).json();
    expect(JSON.parse(listed.result.content[0].text)).toEqual({ ok: true, pages: ['home'] });
    expect(seen.at(-1)).toEqual({ url: `https://shop.example/api/server-action/${CONTENT}/toolListPages`, authorization: 'Bearer msa_key', body: '{}' });
    await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_2', arguments: { input: 'order-7' } } });
    expect(seen.at(-1)?.body).toBe('"order-7"');
  });

  it('a refusal is the tool\'s error, said so the assistant can read why', async () => {
    const refused = await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_2', arguments: { input: 'x' } } })).json();
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('already refunded');
    const forbidden = await (await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list', arguments: {} } })).json();
    expect(forbidden.result.content[0].text).toMatch(/^this person may not/);
  });

  it('no such tool, no such method: protocol errors; a notification: 202; GET: 405', async () => {
    expect((await (await post({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })).json()).error.code).toBe(-32602);
    expect((await (await post({ jsonrpc: '2.0', id: 7, method: 'resources/list' })).json()).error.code).toBe(-32601);
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await serveMcp(new Request('https://shop.example/mcp'), siteActionTools(new Request('https://shop.example/mcp'), { name: 'x', fetch: fakeFetch }))).status).toBe(405);
  });

  it('nobody signed in: 401, naming where this address\'s sign-in is', () => {
    const res = signInFirst(new Request('https://shop.example/mcp'));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${resourceMetadataOf(new URL('https://shop.example/mcp'))}"`);
    expect(resourceMetadataOf(new URL('https://shop.example/mcp'))).toBe('https://shop.example/.well-known/oauth-protected-resource/mcp');
  });
});
