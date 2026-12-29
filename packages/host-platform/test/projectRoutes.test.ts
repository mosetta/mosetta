import { describe, expect, it, vi } from 'vitest';
import { runtimeContextFor, runtimeTargets } from '../src/platform/projectRuntimeContextHttp';
import { platformRoutes } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';

function stubConfig(overrides: Partial<IProjectConfig> = {}): IProjectConfig {
  return {
    providers: [],
    providerOrigin: 'https://code.example.test',
    publicOrigin: 'https://platform.example.test',
    sessionSecret: null,
    authOrigin: null,
    people: new Map(),
    editPages: [],
    loader: null,
    translator: null,
    publicActions: null,
    provisioning: {} as IProjectConfig['provisioning'],
    ...overrides,
  };
}

describe('platformRoutes optional githubRoutes extension', () => {
  it('returns null when githubRoutes is not configured', async () => {
    const res = await platformRoutes.serve(
      new Request('https://platform.example.test/__mosetta__/github/connect'),
      stubConfig({ githubRoutes: null }),
    );
    expect(res).toBeNull();
  });

  it('delegates matching prefix requests to injected githubRoutes when provisioning is active', async () => {
    const seen: string[] = [];
    const res = await platformRoutes.serve(
      new Request('https://platform.example.test/__mosetta__/github/connect?return=/'),
      stubConfig({
        githubRoutes: {
          prefix: '/__mosetta__/github',
          handle: (req) => {
            seen.push(new URL(req.url).pathname);
            return new Response(null, { status: 302, headers: { location: '/github/connect?return=/' } });
          },
        },
      }),
    );
    expect(res?.status).toBe(302);
    expect(seen).toEqual(['/__mosetta__/github/connect']);
  });

  it('ignores injected githubRoutes when provisioning is null', async () => {
    const res = await platformRoutes.serve(
      new Request('https://site.example.test/__mosetta__/github/connect'),
      stubConfig({
        provisioning: null,
        githubRoutes: {
          prefix: '/__mosetta__/github',
          handle: () => new Response('unexpected', { status: 200 }),
        },
      }),
    );
    expect(res).toBeNull();
  });
});

describe('owner project runtime preference', () => {
  const path = 'https://site.example.test/__mosetta__/runtime-context';
  function fixture(permission = '*') {
    const writes: [string, string][] = [];
    const may = [{ projectId: 'p', permission, scopeId: '*' }];
    const config = stubConfig({
      projectId: 'p', people: new Map([['person', may]]),
      identity: {
        caller: () => Promise.resolve({ person: { id: 'person' }, current: { may }, proof: { via: [] } }),
      } as unknown as IProjectConfig['identity'],
      loader: { supportsContextPolicy: true, get: () => {
        throw new Error('unexpected dispatch');
      } },
      runtimeContext: {
        read: () => Promise.resolve({ policy: 'isolated', revision: 4 }),
        set: (actor, policy) => {
          writes.push([actor, policy]);
          return Promise.resolve(true);
        },
      },
    });
    const put = (body: unknown, origin = 'https://site.example.test') => platformRoutes.serve(new Request(path, {
      method: 'PUT', body: JSON.stringify(body), headers: { origin, 'content-type': 'application/json' },
    }), config);
    return { config, writes, put };
  }

  it('requires the current project ownership ceiling, matching origin and a supported host', async () => {
    const { config, put, writes } = fixture();
    const body = { contextPolicy: 'reusable' };
    const read = await platformRoutes.serve(new Request(path), config);
    expect(await read?.json()).toEqual({ contextPolicy: 'isolated', revision: 4 });
    expect(read?.headers.get('cache-control')).toContain('no-store');
    expect((await platformRoutes.serve(new Request(path), stubConfig()))?.status).toBe(401);
    expect((await platformRoutes.serve(new Request(path), { ...config, loader: null }))?.status).toBe(501);
    expect((await fixture('content.edit').put(body))?.status).toBe(403);
    expect((await put(body, 'https://other.example.test'))?.status).toBe(403);
    for (const invalid of [{ ...body, projectId: 'x' }, { contextPolicy: 'prepared' }, 'x'.repeat(2048), null]) {
      expect((await put(invalid))?.status).toBe(400);
    }
    expect(writes).toEqual([]);
    expect((await put(body))?.status).toBe(200);
    expect(writes).toEqual([['person', 'reusable']]);
  });

  it('scopes reads and writes to a single target and never downgrades malformed queries to project defaults', async () => {
    const { config, writes } = fixture();
    const setHandler = vi.fn(() => Promise.resolve(true));
    const read = vi.fn(() => Promise.resolve({
      policy: 'reusable' as const, revision: 3, handlerPolicy: 'inherit' as const, handlerRevision: 4, projectScope: 'internal',
    }));
    const hosted = { ...config, runtimeContext: { ...config.runtimeContext!, read, setHandler } };
    expect(platformRoutes.describe(hosted, true)).toHaveProperty('runtimeContextPath', new URL(path).pathname);
    expect(platformRoutes.describe(hosted, false)).not.toHaveProperty('runtimeContextPath');
    const url = path + '?kind=action&id=%40shop%2Fpalette%2Fcart%2Fadd';
    const expected = { kind: 'action', id: '@shop/palette/cart/add' };
    const get = await platformRoutes.serve(new Request(url), hosted);
    expect(await get?.json()).toEqual({ contextPolicy: 'reusable', revision: 3, handlerPolicy: 'inherit', handlerRevision: 4 });
    expect(read).toHaveBeenCalledWith(expected);
    const change = (to: string, ctx = hosted) => platformRoutes.serve(new Request(to, {
      method: 'PUT', headers: { origin: new URL(path).origin }, body: JSON.stringify({ contextPolicy: 'inherit' }),
    }), ctx);
    expect((await change(url))?.status).toBe(200);
    expect(setHandler).toHaveBeenCalledWith('person', expected, 'inherit');
    for (const query of ['', '?kind=ssr', '?catalog=1', '?kind=action&id=x', '?id=a&kind=bad', '?kind=ssr&id=/a',
      '?kind=ssr&id=a&id=b', '?kind=action&id=pkg@1/cart/add', '?kind=action&id=pkg/cart/..']) {
      expect((await change(path + query))?.status).toBe(400);
    }
    expect((await change(url, { ...hosted, people: fixture('content.edit').config.people }))?.status).toBe(403);
    expect(setHandler).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it('fails closed on authorization loss or storage failure', async () => {
    const { config } = fixture();
    const failed = { read: () => Promise.reject(new Error('database details')), set: () => Promise.resolve(false) };
    const get = await platformRoutes.serve(new Request(path), { ...config, runtimeContext: failed });
    expect(get?.status).toBe(503);
    expect(await get?.text()).not.toContain('database details');
    const req = new Request(path, { method: 'PUT', body: '{"contextPolicy":"isolated"}' });
    expect((await platformRoutes.serve(req, { ...config, runtimeContext: failed }))?.status).toBe(403);
  });
});

describe('handler context selection', () => {
  const target = { kind: 'action', id: '@shop/palette/cart/add' } as const;

  it('limits the chooser to stable page names and version-free server handlers', () => {
    const offer = { module: '@shop/palette@1.0.2/cart/server', actions: [{ name: 'add' }], handlers: [{ name: 'pay' }] };
    const offers = [offer, { ...offer, module: '@shop/palette@1.1.0/cart/server' }, { ...offer, module: 'wrong' }];
    expect(runtimeTargets(['home', 'home', '/path', '../private'], offers as Parameters<typeof runtimeTargets>[1])).toEqual([
      { kind: 'ssr', id: 'home' }, target, { ...target, id: '@shop/palette/cart/pay' },
    ]);
  });

  it('memoizes only the same handler and event and refreshes after a mutation', async () => {
    const contexts = {
      read: vi.fn(() => Promise.resolve({ policy: 'isolated', revision: 3, handlerPolicy: 'inherit', handlerRevision: 0 })),
      setHandler: vi.fn(() => Promise.resolve(true)),
      set: vi.fn(() => Promise.resolve(true)),
    };
    const platform = { loader: { supportsContextPolicy: true }, registry: { runtimeContexts: contexts } };
    const event = () => runtimeContextFor(platform as unknown as Parameters<typeof runtimeContextFor>[0], 'site')!;
    const first = event();
    const other = { ...target, id: '@shop/palette/cart/pay' };
    const [read] = await Promise.all([first.read(target), first.read({ ...target }), first.read(other)]);
    expect(read).toMatchObject({ projectScope: 'site', policy: 'isolated' });
    expect(contexts.read).toHaveBeenCalledTimes(2);
    await first.setHandler!('actor', target, 'inherit');
    expect(contexts.setHandler).toHaveBeenCalledWith('site', 'actor', target, 'inherit');
    await first.read(target);
    await first.set('actor', 'isolated');
    await first.read(target);
    await event().read(target);
    expect(contexts.read).toHaveBeenCalledTimes(5);
  });
});
