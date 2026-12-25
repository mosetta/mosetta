// The site's ADDRESSES as the runner serves them, and what the site's modules OFFER. What is pinned:
// a request finds its address by route (the most specific one, its parameters filled); the editor's
// own modules on an address are led to their latest, the site's stay as published; the offers are
// the newest version of each module of a connected palette, as its build described it; a page's
// render is told who calls, never what the person is in the project.
import { describe, expect, it, vi } from 'vitest';
import type { IBlueprintManifest } from '../../content/src/roots';
import type { IModuleDescription } from '../../server-action/src/core/core';
import { chooseLineFor } from '../src/factory/gateRouting';
import type { IGateDeps, ISiteAsked } from '../src/factory/gateRouting';
import type { IGrants } from '../src/factory/shared';
import { ServerTiming } from '../src/serverTiming';
import { actionCallOf, descriptorOffers, endpointCallOf, ledEndpoint, matchEndpoint, offersOf, serverToolLeadOf } from '../src/siteEndpoints';
import { pageCallerWord } from '../src/siteComposition';

const MCP = '@mosetta/editor@0.0.69/mcp/server';
const ORDERS = 'shop@1.2.0/orders/server';

const roots: IBlueprintManifest = {
  v: 1,
  pages: {
    home: { root: 'ui@1.0.0/root/component', refs: [] },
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
  const catalog = { '@mosetta/editor@0.0.70/__palette__/distribution': { reference: { type: 'distribution', namespace: '@mosetta/editor' }, internal: true } };
  const privateIds = [MCP, '@mosetta/editor@0.0.70/mcp/server', '@mosetta/editor@0.0.9/mcp/server', ORDERS, 'shop@1.3.0/orders/server'];
  const lead = serverToolLeadOf(catalog, privateIds);

  it('an internal palette\'s module leads to the newest version held; the site\'s own stays as published', () => {
    expect(lead(MCP)).toBe('@mosetta/editor@0.0.70/mcp/server');
    expect(lead(ORDERS)).toBe(ORDERS);
    expect(ledEndpoint(matchEndpoint(roots, new URL('https://shop.example/mcp'))!, lead).entry.module).toBe('@mosetta/editor@0.0.70/mcp/server');
  });
});

describe('what the site\'s modules offer', () => {
  const tools = (name: string): IModuleDescription => ({ actions: [{ name, description: name, input: { type: 'object' }, tool: name }], handlers: [] });
  const offers = new Map<string, IModuleDescription>([
    [ORDERS, tools('old')],
    ['shop@1.3.0/orders/server', tools('list')],
    [MCP, { actions: [], handlers: [{ name: 'mcp', description: 'A connector' }] }],
    ['blog@1.0.0/feed/server', { actions: [], handlers: [] }],
    ['off@1.0.0/x/server', tools('x')],
  ]);

  it('the newest version of each module of a connected palette, the ones offering anything', () => {
    expect(offersOf(offers, ['off']).map((m) => m.module)).toEqual([MCP, 'shop@1.3.0/orders/server']);
    expect(offersOf(offers, ['off'])[1].actions[0].name).toBe('list');
  });

  it('a descriptor\'s offers as its build wrote them — or none', () => {
    expect(descriptorOffers({ id: ORDERS, offers: tools('list') })).toEqual(tools('list'));
    expect(descriptorOffers({ id: ORDERS })).toBeNull();
    expect(descriptorOffers({ id: ORDERS, offers: { actions: 'no' } })).toBeNull();
  });
});

describe('public page rendering receives no authenticated identity', () => {
  it('removes privileged, display-only and malformed identities before shared rendering', () => {
    expect(pageCallerWord(JSON.stringify({ id: 'u_octocat', via: 'github', login: 'octocat', may: [{ projectId: 'site', permission: '*', scopeId: '*' }] }))).toBeNull();
    const plain = JSON.stringify({ via: 'github', login: 'octocat' });
    expect(pageCallerWord(plain)).toBeNull();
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

describe('chooseLineFor HTTP method guards on /api/server-action/*', () => {
  const tileDescriptorFor = vi.fn().mockResolvedValue({
    entities: [],
    catalog: {},
    graph: {},
    offers: new Map([[ORDERS, { actions: [{ name: 'list', description: 'List', input: { type: 'object' } }], handlers: [] }]]),
    privateTileHostOf: new Map([[ORDERS, 'primary']]),
  });
  const deps = {
    scope: 'test',
    mosaicCache: null,
    knowledge: { tileDescriptorFor },
    lines: {},
    blocks: {},
    engines: { peek: () => undefined },
  } as unknown as IGateDeps;
  const site = {
    selector: 'https://cdn.example/',
    registry: [],
    manager: {},
    resolver: {},
    override: null,
    tab: null,
    epoch: 'e1',
    generation: null,
  } as unknown as ISiteAsked;
  const grants = { actions: [] } as unknown as IGrants;

  it('allows GET and HEAD on /api/server-action/ offers list and rejects other methods with 405', async () => {
    const getRes = await chooseLineFor(deps, {
      request: new Request('https://shop.example/api/server-action/', { method: 'GET' }),
      site, grants, timing: new ServerTiming(),
    });
    expect(getRes).toBeInstanceOf(Response);
    expect((getRes as Response).status).toBe(200);
    expect(await (getRes as Response).json()).toMatchObject({ modules: [{ module: ORDERS }] });

    const putOffers = await chooseLineFor(deps, {
      request: new Request('https://shop.example/api/server-action/', { method: 'PUT', body: '{}' }),
      site, grants, timing: new ServerTiming(),
    });
    expect(putOffers).toBeInstanceOf(Response);
    expect((putOffers as Response).status).toBe(405);
    expect((putOffers as Response).headers.get('allow')).toBe('GET, HEAD');
    expect((await (putOffers as Response).json()).error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('rejects GET, PUT, DELETE, and PATCH on /api/server-action/<module>/<action> with 405 Allow: POST before loading catalogs', async () => {
    tileDescriptorFor.mockClear();
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const init: RequestInit = method === 'GET' || method === 'HEAD' ? { method } : { method, body: '{}' };
      const res = await chooseLineFor(deps, {
        request: new Request(`https://shop.example/api/server-action/${ORDERS}/list`, init),
        site, grants, timing: new ServerTiming(),
      });
      expect(res, `${method} returns Response`).toBeInstanceOf(Response);
      expect((res as Response).status, `${method} -> 405`).toBe(405);
      expect((res as Response).headers.get('allow')).toBe('POST');
      expect((await (res as Response).json()).error.code).toBe('METHOD_NOT_ALLOWED');
    }
    expect(tileDescriptorFor).not.toHaveBeenCalled();
  });
});
