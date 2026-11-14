// The site's ADDRESSES as the runner serves them, and what the site's modules OFFER. What is pinned:
// a request finds its address by route (the most specific one, its parameters filled); the editor's
// own modules on an address are led to their latest, the site's stay as published; the offers are
// the newest version of each module of a connected palette, as its build described it; a page's
// render is told who calls, never what the person is in the project.
import { describe, expect, it } from 'vitest';
import type { IBlueprintManifest } from '../../content/src/roots';
import type { IModuleDescription } from '../../server-action/src/core/core';
import { actionCallOf, descriptorOffers, endpointCallOf, ledEndpoint, matchEndpoint, offersOf, serverToolLeadOf } from '../../server/src/siteEndpoints';
import { pageCallerWord } from '../../server/src/siteComposition';

const MCP = '_ns_mosetta-editor_t_server_n_mcp_v_0_0_69';
const ORDERS = '_ns_shop_t_server_n_orders_v_1_2_0';

const roots: IBlueprintManifest = {
  v: 1,
  pages: {
    home: { root: '_ns_ui_t_component_n_root_v_1', refs: [] },
    mcp: { refs: [], endpoint: { pattern: '/mcp', kind: 'handler', module: MCP, handler: 'mcp', settings: { title: 'Shop' } } },
    feed: { refs: [], endpoint: { pattern: '/feed/{lang}', kind: 'handler', module: ORDERS, handler: 'feed' } },
  },
  prefabs: {},
};

describe('an address found by its route', () => {
  it('the most specific address at the route, its parameters filled; a page\'s route is none', () => {
    expect(matchEndpoint(roots, new URL('https://shop.example/mcp'))?.name).toBe('mcp');
    const feed = matchEndpoint(roots, new URL('https://shop.example/feed/ru'))!;
    expect(endpointCallOf(feed)).toEqual({ address: 'feed', pattern: '/feed/{lang}', params: { lang: 'ru' }, handler: 'feed', settings: {} });
    expect(matchEndpoint(roots, new URL('https://shop.example/'))).toBeNull();
    expect(matchEndpoint({ v: 1, pages: {}, prefabs: {} }, new URL('https://shop.example/mcp'))).toBeNull();
  });
});

describe('the editor\'s own modules at their latest', () => {
  const catalog = { '_ns_mosetta-editor_t_distribution_n_mosetta-editor_v_0_0_70': { reference: { type: 'distribution', namespace: 'mosetta-editor' }, internal: true } };
  const privateIds = [MCP, '_ns_mosetta-editor_t_server_n_mcp_v_0_0_70', '_ns_mosetta-editor_t_server_n_mcp_v_0_0_9', ORDERS, '_ns_shop_t_server_n_orders_v_1_3_0'];
  const lead = serverToolLeadOf(catalog, privateIds);

  it('an internal palette\'s module leads to the newest version held; the site\'s own stays as published', () => {
    expect(lead(MCP)).toBe('_ns_mosetta-editor_t_server_n_mcp_v_0_0_70');
    expect(lead(ORDERS)).toBe(ORDERS);
    expect(ledEndpoint(matchEndpoint(roots, new URL('https://shop.example/mcp'))!, lead).entry.module).toBe('_ns_mosetta-editor_t_server_n_mcp_v_0_0_70');
  });
});

describe('what the site\'s modules offer', () => {
  const tools = (name: string): IModuleDescription => ({ actions: [{ name, description: name, input: { type: 'object' }, tool: name }], handlers: [] });
  const offers = new Map<string, IModuleDescription>([
    [ORDERS, tools('old')],
    ['_ns_shop_t_server_n_orders_v_1_3_0', tools('list')],
    [MCP, { actions: [], handlers: [{ name: 'mcp', description: 'A connector' }] }],
    ['_ns_blog_t_server_n_feed_v_1', { actions: [], handlers: [] }],
    ['_ns_off_t_server_n_x_v_1', tools('x')],
  ]);

  it('the newest version of each module of a connected palette, the ones offering anything', () => {
    expect(offersOf(offers, ['off']).map((m) => m.module)).toEqual([MCP, '_ns_shop_t_server_n_orders_v_1_3_0']);
    expect(offersOf(offers, ['off'])[1].actions[0].name).toBe('list');
  });

  it('a descriptor\'s offers as its build wrote them — or none', () => {
    expect(descriptorOffers({ id: ORDERS, offers: tools('list') })).toEqual(tools('list'));
    expect(descriptorOffers({ id: ORDERS })).toBeNull();
    expect(descriptorOffers({ id: ORDERS, offers: { actions: 'no' } })).toBeNull();
  });
});

describe('a page\'s render is told who, never what the person may do on the site', () => {
  it('what they may leaves; the rest stays; a word that is no caller is nobody', () => {
    expect(JSON.parse(pageCallerWord(JSON.stringify({ id: 'u_octocat', via: 'github', login: 'octocat', may: [{ permission: '*' }] }))!)).toEqual({ id: 'u_octocat', via: 'github', login: 'octocat' });
    const plain = JSON.stringify({ via: 'github', login: 'octocat' });
    expect(pageCallerWord(plain)).toBe(plain);
    expect(pageCallerWord(null)).toBeNull();
    expect(pageCallerWord('{not json')).toBeNull();
  });
});

describe('an address bound to an action', () => {
  it('a call at the action\'s own route: the body as it came; a GET\'s query as its JSON input, a name given twice a list', () => {
    const path = `/api/server-action/${ORDERS}/list`;
    expect(actionCallOf(new Request('https://shop.example/api/orders', { method: 'POST', body: '{"days":3}' }), new URL('https://shop.example/api/orders'), path))
      .toEqual({ url: `https://shop.example${path}`, method: 'POST', body: null });
    const url = new URL('https://shop.example/api/orders?days=3&tag=a&tag=b');
    const call = actionCallOf(new Request(url), url, path);
    expect(call).toMatchObject({ url: `https://shop.example${path}`, method: 'POST' });
    expect(JSON.parse(call.body!)).toEqual({ days: '3', tag: ['a', 'b'] });
  });
});
