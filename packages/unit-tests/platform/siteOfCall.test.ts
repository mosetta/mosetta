// Site metadata names destinations; only a fresh private invocation port carries authority.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostContextCodec, ServerActionToken, SITE_HEADER } from '../../server-action/src/core/core';
import { defineServerSide, DiInject, DiServerAction, ServerAction, SITE_TOKEN } from '../../server-action/src/server/server';
import type { ICreateSchema, ISiteOfCall } from '../../server-action/src/server/server';
import type { ICallerFetch } from '../../server-action/src/core/core';
import { SiteActionToolsServer } from '../../server-action/src/mcp/mcp';

const word = (value: unknown): string => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const namedRequest = () => new Request('https://assistant.example/action', {
  headers: { [SITE_HEADER]: HostContextCodec.encodeSite({ origin: 'https://shop.example', code: { api: 'https://api.example', palette: 'shop' } }),
    authorization: 'Bearer must-stay-at-host', cookie: '__Host-mosetta-session=opaque' },
});
afterEach(() => vi.unstubAllGlobals());

describe('public site routing metadata', () => {
  it('accepts origin and optional code destination without a transferable key', () => {
    const metadata = { origin: 'https://shop.example', code: { api: 'https://api.example', palette: 'shop' } };
    expect(HostContextCodec.parseSite(HostContextCodec.encodeSite(metadata))).toEqual(metadata);
    const site = HostContextCodec.siteOfRequest(namedRequest());
    expect(site.origin).toBe(metadata.origin);
    expect(site.code).toMatchObject(metadata.code);
    expect('authorization' in site).toBe(false);
    expect('key' in site).toBe(false);
    expect('key' in site.code!).toBe(false);
    expect(JSON.stringify(site)).not.toContain('must-stay-at-host');
  });

  it('rejects replaced credential-bearing words and malformed destinations', () => {
    for (const metadata of [
      { origin: 'https://shop.example', key: 'msa_old' },
      { origin: 'https://shop.example', authorization: 'Bearer old' },
      { origin: 'https://shop.example', code: { api: 'https://api.example', palette: 'shop', key: 'mst_old' } },
      { origin: 'https://shop.example/path' },
      { origin: 'https://user:password@shop.example' },
      { origin: 'https://shop.example', code: { api: 'https://api.example/path', palette: 'shop' } },
      { origin: 'https://shop.example', code: { api: 'https://api.example', palette: '../other' } },
    ]) expect(HostContextCodec.parseSite(word(metadata))).toBeNull();
    expect(HostContextCodec.parseSite(null)).toBeNull();
    expect(HostContextCodec.parseSite('not-json')).toBeNull();
  });
});

describe('destination-bound site callbacks', () => {
  it('uses the private port and strips asserted host metadata without copying incoming credentials', async () => {
    const seen: Request[] = [];
    const site = HostContextCodec.siteOfRequest(namedRequest(), { fetch: (request) => {
      seen.push(request);
      return Promise.resolve(new Response('{}'));
    } });
    await site.fetch('/api/server-action/tile/save', { method: 'POST', body: '{}', headers: {
      'content-type': 'application/json', 'x-mosetta-identity': 'forged', 'x-mosetta-project-access': 'forged',
    } });
    await site.code!.fetch('/code/shop/draft', { method: 'POST' });
    expect(seen.map((request) => request.url)).toEqual([
      'https://shop.example/api/server-action/tile/save', 'https://api.example/code/shop/draft',
    ]);
    expect([...seen[0].headers.keys()]).toEqual(['content-type']);
    expect(seen.every((request) => request.redirect === 'manual')).toBe(true);
    expect(await seen[0].text()).toBe('{}');
  });

  it('rejects destination escapes and replacement credentials before invoking the host', () => {
    const send = vi.fn(() => Promise.resolve(new Response()));
    const site = HostContextCodec.siteOfRequest(namedRequest(), { fetch: send });
    expect(() => site.fetch('https://outside.example/')).toThrow(/declared origin/);
    expect(() => site.code!.fetch('https://shop.example/')).toThrow(/declared origin/);
    expect(() => site.fetch('/action', { headers: { authorization: 'Bearer other' } })).toThrow(/replace/);
    expect(() => site.fetch('/action', { headers: { cookie: 'owner=session' } })).toThrow(/replace/);
    expect(send).not.toHaveBeenCalled();
  });

  it('has anonymous network access when no private authority was supplied, even with incoming bearer and cookie', async () => {
    const send = vi.fn((request: Request) => {
      expect(request.headers.has('authorization')).toBe(false);
      expect(request.headers.has('cookie')).toBe(false);
      return Promise.resolve(new Response('{}'));
    });
    vi.stubGlobal('fetch', send);
    const site = HostContextCodec.siteOfRequest(namedRequest());
    await site.fetch('/public');
    expect(send).toHaveBeenCalledTimes(1);
    expect(HostContextCodec.siteOfRequest(new Request('https://blog.example/')).origin).toBe('https://blog.example');
  });
});

const whereToken = new ServerActionToken<{}, unknown>({ actionName: 'where' });
@DiServerAction(whereToken)
class WhereAction extends ServerAction<{}, unknown> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action() {
    return { origin: this.site.origin, callback: await (await this.site.fetch('/current')).json() as unknown,
      transferable: 'authorization' in this.site || 'key' in (this.site.code ?? {}) };
  }
}
const module = defineServerSide({ services: [WhereAction] });

describe('the SDK invocation scope', () => {
  it('injects a fresh callback for consecutive calls to the same module with the same metadata', async () => {
    for (const marker of ['first', 'second']) {
      const response = await module.fetch(new Request('https://assistant.example/api/server-action/_ns_test_t_server_n_where_v_1/where', {
        method: 'POST', headers: { 'content-type': 'application/json', [SITE_HEADER]: HostContextCodec.encodeSite({ origin: 'https://shop.example' }) }, body: '{}',
      }), { CALLER_OUTBOUND: { fetch: () => Promise.resolve(Response.json({ marker })) } });
      expect(await response.json()).toEqual({ origin: 'https://shop.example', callback: { marker }, transferable: false });
    }
  });

  it('discovers and calls MCP tools through the injected capability without a key in application headers', async () => {
    const seen: Request[] = [];
    const caller: ICallerFetch = { fetch: (request) => {
      seen.push(request);
      if (new URL(request.url).pathname === '/api/server-action/') return Promise.resolve(Response.json({ modules: [
        { module: '_ns_shop_t_server_n_orders_v_1', handlers: [], actions: [{ name: 'list', description: 'Orders', input: { type: 'object' }, tool: 'list_orders' }] },
      ] }));
      return Promise.resolve(Response.json({ orders: [] }));
    } };
    const tools = new SiteActionToolsServer(HostContextCodec.siteOfRequest(namedRequest(), caller), { name: 'shop' });
    expect((await tools.tools()).map((tool) => tool.name)).toEqual(['list_orders']);
    await tools.call('list_orders', {});
    expect(seen.map((request) => new URL(request.url).origin)).toEqual(['https://shop.example', 'https://shop.example']);
    expect(seen.every((request) => !request.headers.has('authorization') && !request.headers.has('cookie'))).toBe(true);
  });
});
