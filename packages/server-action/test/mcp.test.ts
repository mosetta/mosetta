// MCP for a handler (`@mosetta/server-action/mcp`): the protocol, and a server whose tools are the
// site's actions. What is pinned: the handshake, a list, a call, a refusal as the tool's error, a
// notification, protocol errors; the site's tools named by the action's word, each name once, an
// action that takes no object wrapped; calls use a supplied site capability; an address may serve only some tools. The tools one action serves (a palette's
// own): its list and calls asked with the caller's key, a picture passed on, an unreachable one
// serving none; servers joined — the first to name a tool serves it, a call asks no server after it.
import { describe, expect, it } from 'vitest';
import { ActionMcpToolsServer, JoinedMcpServer, McpRpcDispatcher, resourceMetadataOf, signInFirst, SiteActionToolsServer, textResult, toolIdOf, toolsOfOffers } from '../src/mcp/mcp';
import type { ISiteOfCall } from '../src/core/core';
import type { IMcpServer, IOfferingModule } from '../src/mcp/mcp';

const CONTENT = '@mosetta/editor@0.0.69/content/server';
const ORDERS = 'shop@1.2.0/orders/server';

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
    expect(toolIdOf('@acme/shop@1.0.0/billing/orders/server', 'refund')).toBe('@acme/shop/billing/orders.refund');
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
  const site: ISiteOfCall = { origin: 'https://shop.example', code: null,
    fetch: (path, init) => fakeFetch(new URL(path, 'https://shop.example'), init) };
  const post = (body: unknown) => {
    const request = new Request('https://shop.example/mcp', { method: 'POST', headers: { authorization: 'Bearer msa_key' }, body: JSON.stringify(body) });
    return McpRpcDispatcher.serve(request, new SiteActionToolsServer(site, { name: 'Shop', instructions: 'A shop.' }));
  };

  it('the handshake: the revision asked for, the name and what the assistant is told', async () => {
    const body = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    expect(body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'Shop' }, instructions: 'A shop.', capabilities: { tools: { listChanged: false } } });
  });

  it('a call uses the injected site capability without copying request credentials; a wrapped tool hands over its `input`', async () => {
    seen.length = 0;
    const listed = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_pages', arguments: {} } })).json();
    expect(JSON.parse(listed.result.content[0].text)).toEqual({ ok: true, pages: ['home'] });
    expect(seen.at(-1)).toEqual({ url: `https://shop.example/api/server-action/${CONTENT}/toolListPages`, authorization: null, body: '{}' });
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
    expect((await McpRpcDispatcher.serve(new Request('https://shop.example/mcp'), new SiteActionToolsServer(site, { name: 'x' }))).status).toBe(405);
  });

  it('nobody signed in: 401, naming where this address\'s sign-in is', () => {
    const res = signInFirst(new Request('https://shop.example/mcp'));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${resourceMetadataOf(new URL('https://shop.example/mcp'))}"`);
    expect(resourceMetadataOf(new URL('https://shop.example/mcp'))).toBe('https://shop.example/.well-known/oauth-protected-resource/mcp');
  });
});

describe('the tools one action serves, and servers joined', () => {
  const asked: { call: string | null; authorization: string | null }[] = [];
  const hostFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { call?: { name: string; args?: unknown } };
    asked.push({ call: body.call?.name ?? null, authorization: new Headers(init?.headers).get('authorization') });
    if (!body.call) {
      return Promise.resolve(Response.json({
        instructions: 'The palette\'s rules.',
        tools: [
          { name: 'list_pages', description: 'the palette\'s list', inputSchema: { type: 'object' } },
          { name: 'look_at_page', description: 'a picture', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
          { name: 'read_code', description: 'code', inputSchema: { type: 'object' } },
          { name: 'nameless' },
        ],
      }));
    }
    if (body.call.name === 'read_code') return Promise.resolve(Response.json({ error: { code: 'FORBIDDEN', message: 'the site gave no way to its code' } }, { status: 403 }));
    return Promise.resolve(Response.json({ result: { content: [{ type: 'text', text: 'looked' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] } }));
  }) as typeof fetch;
  const host = (only: ReadonlySet<string> | null = null) => new ActionMcpToolsServer('https://shop.example/api/server-action/@mosetta/assistant@0.0.6/assistant/server/tools', { name: 'assistant', only, fetch: hostFetch });

  it('lists and calls the action\'s tools through its supplied transport; a picture comes through; a refusal is the tool\'s answer', async () => {
    asked.length = 0;
    expect((await host().tools()).map((t) => t.name), 'what is no tool is not listed').toEqual(['list_pages', 'look_at_page', 'read_code']);
    expect(await host(new Set(['look_at_page'])).tools()).toHaveLength(1);
    const looked = await host().call('look_at_page', { name: 'home' });
    expect(looked.content[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/png' });
    expect(await host().call('read_code', {})).toEqual({ content: [{ type: 'text', text: 'read_code: the site gave no way to its code' }], isError: true });
    expect(asked.every((a) => a.authorization === null)).toBe(true);
    expect(asked.map((a) => a.call)).toEqual([null, null, 'look_at_page', 'read_code']);
    const instructions = host().instructions;
    expect(typeof instructions === 'function' ? await instructions() : instructions).toBe('The palette\'s rules.');
    const none = host(new Set(['nothing'])).instructions;
    expect(typeof none === 'function' ? await none() : none, 'an action that serves no tool here tells nothing').toBeUndefined();
  });

  it('an action that cannot be reached serves no tools', async () => {
    const down = new ActionMcpToolsServer('https://shop.example/api/server-action/x/tools', { name: 'assistant', fetch: (() => Promise.resolve(new Response(null, { status: 401 }))) });
    expect(await down.tools()).toEqual([]);
  });

  it('joined: the first to name a tool serves it; a call asks no server after the one that serves it; the words of each, then the connector\'s own', async () => {
    const calls: string[] = [];
    const own: IMcpServer = {
      name: 'site',
      tools: () => Promise.resolve([{ name: 'list_pages', description: 'the palette\'s list', inputSchema: { type: 'object' } }]),
      call: (name) => {
        calls.push(`site:${name}`);
        return Promise.resolve(textResult('mine'));
      },
    };
    let hostListed = 0;
    const counted: IMcpServer = { ...host(), tools: () => {
      hostListed += 1;
      return host().tools();
    }, call: (name, args) => {
      calls.push(`host:${name}`);
      return host().call(name, args);
    } };
    const joined = new JoinedMcpServer('Shop', [own, counted], 'About the shop.');
    expect((await joined.tools()).map((t) => [t.name, t.description])).toEqual([['list_pages', 'the palette\'s list'], ['look_at_page', 'a picture'], ['read_code', 'code']]);
    hostListed = 0;
    await joined.call('list_pages', {});
    expect(hostListed, 'the site\'s own tool: the other server is not asked').toBe(0);
    await joined.call('look_at_page', {});
    expect(calls).toEqual(['site:list_pages', 'host:look_at_page']);
    const said = joined.instructions;
    expect(typeof said === 'function' ? await said() : said).toBe('The palette\'s rules.\n\nAbout the shop.');

    const request = new Request('https://shop.example/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'look_at_page', arguments: {} } }) });
    const answered = await (await McpRpcDispatcher.serve(request, joined)).json();
    expect(answered.result.content.map((c: { type: string }) => c.type)).toEqual(['text', 'image']);
  });
});
