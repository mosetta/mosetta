import { describe, expect, it, vi } from 'vitest';
import {
  CALLER_TOKEN,
  DESCRIBE_HEADER,
  formatClientActionCacheControl,
  parseClientActionCacheControl,
  PERSONAL_MEMORY_TOKEN,
  ServerActionStreamToken,
  ServerActionToken,
} from '../src/core/core';
import type { IExecuteServerActionOptions, IServerActionResult, TServerActionCache } from '../src/core/core';
import { ProjectAccess } from '../src/access/access';
import {
  defineServerSide,
  DiInject,
  DiServerAction,
  DiServerStreamAction,
  ServerAction,
  ServerStreamAction,
  ServiceDescriber,
  SITE_TOKEN,
} from '../src/server/server';
import type { ICaller, ICreateSchema, IServerActionAccess, ISiteOfCall } from '../src/server/server';
import {
  AUTH_CHANGE_EVENT,
  FetchServerActionExecutor,
  notifyAuthChange,
  ServerDataManager,
  SuccessServerData,
} from '../src/client/client';
import { JsonClientSerializer, ServerActionExecutor } from '../src/core/core';

class TestExecutor extends ServerActionExecutor {
  calls: IExecuteServerActionOptions[] = [];

  nextResponder: (options: IExecuteServerActionOptions) => Promise<IServerActionResult<unknown>>;

  constructor(responder: (options: IExecuteServerActionOptions) => Promise<IServerActionResult<unknown>>) {
    super();
    this.nextResponder = responder;
  }

  executeServerAction<TOutput>(options: IExecuteServerActionOptions): Promise<IServerActionResult<TOutput>> {
    this.calls.push(options);
    return this.nextResponder(options) as Promise<IServerActionResult<TOutput>>;
  }
}

describe('PM-0086 @DiServerAction cache contract, validation, and runtime headers', () => {
  it('omits cache by default or on "none", and serializes client, server, and combined cache policies', async () => {
    const defaultToken = new ServerActionToken<{ x: number }, { y: number }>({ actionName: 'defaultAction' });
    const noneToken = new ServerActionToken<{ x: number }, { y: number }>({ actionName: 'noneAction' });
    const clientToken = new ServerActionToken<{ x: number }, { y: number }>({ actionName: 'clientCached' });
    const serverToken = new ServerActionToken<{ x: number }, { y: number }>({ actionName: 'serverCached' });
    const bothToken = new ServerActionToken<{ x: number }, { y: number }>({ actionName: 'bothCached' });

    @DiServerAction(defaultToken)
    class DefaultAction extends ServerAction<{ x: number }, { y: number }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({ x: builder.number() }); 
      }

      action({ input }: { input: { x: number } }) {
        return Promise.resolve({ y: input.x + 1 }); 
      }
    }

    @DiServerAction(noneToken, { cache: 'none' })
    class NoneAction extends ServerAction<{ x: number }, { y: number }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({ x: builder.number() }); 
      }

      action({ input }: { input: { x: number } }) {
        return Promise.resolve({ y: input.x + 1 }); 
      }
    }

    @DiServerAction(clientToken, {
      cache: { client: { ttlSec: 60, swrSec: 300 } },
      capabilities: ['content.read'],
      permission: { name: 'analytics.read', target: 'project', title: 'Read analytics', about: 'View personal analytics' },
    })
    class ClientCachedAction extends ServerAction<{ x: number }, { y: number }> {
      authorize({ caller }: IServerActionAccess<{ x: number }>) {
        return Boolean(caller); 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({ x: builder.number() }); 
      }

      action({ input }: { input: { x: number } }) {
        return Promise.resolve({ y: input.x * 2 }); 
      }
    }

    @DiServerAction(serverToken, { readOnly: true, cache: { server: { ttlSec: 300 } } })
    class ServerCachedAction extends ServerAction<{ x: number }, { y: number }> {
      authorize() {
        // public: does not require caller or cookie
        return true;
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({ x: builder.number() }); 
      }

      action({ input }: { input: { x: number } }) {
        return Promise.resolve({ y: input.x * 3 }); 
      }
    }

    @DiServerAction(bothToken, { readOnly: true, cache: { server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } } })
    class BothCachedAction extends ServerAction<{ x: number }, { y: number }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({ x: builder.number() }); 
      }

      action({ input }: { input: { x: number } }) {
        return Promise.resolve({ y: input.x * 4 }); 
      }
    }

    const described = ServiceDescriber.describe([DefaultAction, NoneAction, ClientCachedAction, ServerCachedAction, BothCachedAction]);
    expect(described.actions.find((a) => a.name === 'defaultAction')?.cache).toBeUndefined();
    expect(described.actions.find((a) => a.name === 'noneAction')?.cache).toBeUndefined();
    expect(described.actions.find((a) => a.name === 'clientCached')?.cache).toEqual({ client: { ttlSec: 60, swrSec: 300 } });
    expect(described.actions.find((a) => a.name === 'serverCached')?.cache).toEqual({ server: { ttlSec: 300 } });
    expect(described.actions.find((a) => a.name === 'bothCached')?.cache).toEqual({ server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } });

    const server = defineServerSide({ services: [DefaultAction, ClientCachedAction, BothCachedAction] });
    const okClient = await server.fetch(new Request('https://site.test/api/server-action/mod/clientCached', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mosetta-identity': JSON.stringify({ id: 'u1' }) },
      body: JSON.stringify({ x: 5 }),
    }));
    expect(okClient.status).toBe(200);
    expect(okClient.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=300');
    expect(await okClient.json()).toEqual({ y: 10 });

    // Unauthorized error must NOT carry max-age
    const deniedClient = await server.fetch(new Request('https://site.test/api/server-action/mod/clientCached', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 5 }),
    }));
    expect(deniedClient.status).toBe(401);
    expect(deniedClient.headers.get('cache-control')).toBeNull();

    // Default uncached action emits no max-age
    const plain = await server.fetch(new Request('https://site.test/api/server-action/mod/defaultAction', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 5 }),
    }));
    expect(plain.status).toBe(200);
    expect(plain.headers.get('cache-control')).toBeNull();
  });

  it('rejects malformed cache shapes with INVALID_ACTION_CACHE', () => {
    const cases: unknown[] = [
      'invalid',
      {},
      { extra: true },
      { client: { ttlSec: 0 } },
      { client: { ttlSec: -5 } },
      { client: { ttlSec: Number.NaN } },
      { client: { ttlSec: 10, swrSec: -1 } },
      { client: { ttlSec: 10, bad: 1 } },
      { server: { ttlSec: 0 } },
      { server: { ttlSec: 60, extra: true } },
    ];
    for (const bad of cases) {
      const token = new ServerActionToken<{}, { ok: true }>({ actionName: 'badCache' });
      @DiServerAction(token, { cache: bad as TServerActionCache })
      class BadCacheAction extends ServerAction<{}, { ok: true }> {
        authorize() {
          return true; 
        }

        createSchema({ builder }: ICreateSchema) {
          return builder.object({}); 
        }

        action() {
          return Promise.resolve({ ok: true as const }); 
        }
      }
      expect(() => ServiceDescriber.describe([BadCacheAction])).toThrow(/invalid cache declaration/i);
    }

    const streamTok = new ServerActionStreamToken<{}, { n: number }>({ actionName: 'badStream' });
    @DiServerStreamAction(streamTok, { description: 'stream' })
    class BadStream extends ServerStreamAction<{}, { n: number }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      stream() {
        return Promise.resolve(); 
      }
    }
    expect(ServiceDescriber.describe([BadStream]).actions[0]?.cache).toBeUndefined();
  });

  it('strictly forbids cache.server combined with permission, private capabilities, caller/session auth, or personal DI tokens', async () => {
    const tok = new ServerActionToken<{}, { ok: true }>({ actionName: 'unsafe' });

    @DiServerAction(tok, {
      cache: { server: { ttlSec: 60 } },
      permission: { name: 'orders.read', target: 'project', title: 'Orders', about: 'Read orders' },
    })
    class WithPermission extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([WithPermission])).toThrow(/permission/);

    for (const cap of [
      'content.read',
      'content.write',
      'media.read',
      'media.write',
      'previews.share',
      'code.read',
      'code.manage',
      'repositories.read',
      'database.write',
      'actions.invoke',
      'admin.api',
      'host.outbound',
    ] as const) {
      @DiServerAction(tok, { cache: { server: { ttlSec: 60 } }, capabilities: [cap] })
      class WithCap extends ServerAction<{}, { ok: true }> {
        authorize() {
          return true; 
        }

        createSchema({ builder }: ICreateSchema) {
          return builder.object({}); 
        }

        action() {
          return Promise.resolve({ ok: true as const }); 
        }
      }
      expect(() => ServiceDescriber.describe([WithCap])).toThrow(/private capability/);

      @DiServerAction(tok, { cache: { server: { ttlSec: 60 } }, optionalCapabilities: [cap] })
      class WithOptCap extends ServerAction<{}, { ok: true }> {
        authorize() {
          return true; 
        }

        createSchema({ builder }: ICreateSchema) {
          return builder.object({}); 
        }

        action() {
          return Promise.resolve({ ok: true as const }); 
        }
      }
      expect(() => ServiceDescriber.describe([WithOptCap])).toThrow(/private capability/);
    }

    for (const cap of ['database.read', 'secrets'] as const) {
      @DiServerAction(tok, { cache: { server: { ttlSec: 60 } }, capabilities: [cap] })
      class WithPublicSafeCap extends ServerAction<{}, { ok: true }> {
        authorize() {
          return true;
        }

        createSchema({ builder }: ICreateSchema) {
          return builder.object({});
        }

        action() {
          return Promise.resolve({ ok: true as const });
        }
      }
      expect(ServiceDescriber.describe([WithPublicSafeCap]).actions[0]?.cache).toEqual({ server: { ttlSec: 60 } });
    }

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } }, readOnly: false })
    class NotReadOnly extends ServerAction<{}, { ok: true }> {
      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([NotReadOnly])).toThrow(/readOnly: false/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class ChecksCaller extends ServerAction<{}, { ok: true }> {
      authorize({ caller }: IServerActionAccess<{}>) {
        return Boolean(caller); 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([ChecksCaller])).toThrow(/caller identity/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class ChecksAccessDotCaller extends ServerAction<{}, { ok: true }> {
      authorize(access: IServerActionAccess<{}>) {
        return Boolean(access.caller); 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([ChecksAccessDotCaller])).toThrow(/caller identity/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class ChecksCookie extends ServerAction<{}, { ok: true }> {
      authorize({ request }: IServerActionAccess<{}>) {
        return Boolean(request.headers.get('cookie')); 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([ChecksCookie])).toThrow(/Cookie, Authorization/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class ChecksProjectAccess extends ServerAction<{}, { ok: true }> {
      authorize({ request }: IServerActionAccess<{}>) {
        return Boolean(ProjectAccess.of(request)); 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([ChecksProjectAccess])).toThrow(/ProjectAccess/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class InjectsCaller extends ServerAction<{}, { ok: true }> {
      constructor(@DiInject(CALLER_TOKEN) readonly caller: ICaller | null) {
        super(); 
      }

      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([InjectsCaller])).toThrow(/personal\/caller-scoped DI token/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class InjectsPersonalMemory extends ServerAction<{}, { ok: true }> {
      constructor(@DiInject(PERSONAL_MEMORY_TOKEN) readonly mem: unknown) {
        super(); 
      }

      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([InjectsPersonalMemory])).toThrow(/personal\/caller-scoped DI token/);

    @DiServerAction(tok, { cache: { server: { ttlSec: 60 } } })
    class InjectsSite extends ServerAction<{}, { ok: true }> {
      constructor(@DiInject(SITE_TOKEN) readonly site: ISiteOfCall) {
        super(); 
      }

      authorize() {
        return true; 
      }

      createSchema({ builder }: ICreateSchema) {
        return builder.object({}); 
      }

      action() {
        return Promise.resolve({ ok: true as const }); 
      }
    }
    expect(() => ServiceDescriber.describe([InjectsSite])).toThrow(/personal\/caller-scoped DI token/);

    // Describe HTTP endpoint surfaces 400 UNSAFE_SERVER_ACTION_CACHE for mosetta build
    const server = defineServerSide({ services: [ChecksCaller] });
    const res = await server.fetch(new Request('https://build.invalid/api/server-action/describe/describe', {
      method: 'POST',
      headers: { [DESCRIBE_HEADER]: '1' },
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('UNSAFE_SERVER_ACTION_CACHE');
  });

  it('parses and formats client Cache-Control codecs cleanly', () => {
    expect(formatClientActionCacheControl({ ttlSec: 60 })).toBe('private, max-age=60');
    expect(formatClientActionCacheControl({ ttlSec: 60, swrSec: 300 })).toBe('private, max-age=60, stale-while-revalidate=300');
    expect(parseClientActionCacheControl('private, max-age=60, stale-while-revalidate=300')).toEqual({ ttlSec: 60, swrSec: 300 });
    expect(parseClientActionCacheControl('private, max-age=45')).toEqual({ ttlSec: 45 });
    expect(parseClientActionCacheControl('private, no-store')).toBeNull();
    expect(parseClientActionCacheControl('private, no-cache, max-age=60')).toBeNull();
    expect(parseClientActionCacheControl(null)).toBeNull();
  });
});

describe('PM-0086 client cache TTL, SWR, explicit invalidation, and logout/user-switch reset', () => {
  it('serves fresh hits within ttlSec, revalidates in background during swrSec, and reloads after expiry', async () => {
    let nowMs = 1_000_000;
    let count = 0;
    const executor = new TestExecutor((opts) => {
      count += 1;
      return Promise.resolve({
        requestHash: opts.requestHash,
        output: { version: count },
        clientCache: { ttlSec: 60, swrSec: 120 },
      });
    });
    const manager = new ServerDataManager(executor);
    manager.setClock(() => nowMs);

    const req = { fullId: '@acme/app@1.0.0/stats/server', actionName: 'summary', input: { range: '7d' } };
    const key = '@acme/app@1.0.0/stats/server/summary#{"range":"7d"}';

    manager.ensureQuery({ key, tags: ['stats'], request: req });
    const unsub1 = manager.subscribe(key, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(executor.calls).toHaveLength(1);
    const s1 = manager.snapshot<{ version: number }>(key);
    expect(s1.isSuccess() && s1.serverData.version).toBe(1);
    unsub1();

    // 1) Remount at t + 30s (within ttlSec=60): instant hit, 0 network calls
    nowMs += 30_000;
    manager.ensureQuery({ key, tags: ['stats'], request: req });
    const unsub2 = manager.subscribe(key, () => {});
    expect(executor.calls).toHaveLength(1);
    const s2 = manager.snapshot<{ version: number }>(key);
    expect(s2.isSuccess() && s2.serverData.version).toBe(1);
    unsub2();

    // 2) Remount at t + 90s (within SWR window 60s..180s): keeps stale v1 visible AND triggers background refetch
    nowMs += 60_000;
    const notifications = vi.fn();
    manager.ensureQuery({ key, tags: ['stats'], request: req });
    const unsub3 = manager.subscribe(key, notifications);
    const duringSwr = manager.snapshot<{ version: number }>(key);
    expect(duringSwr.isSuccess() && duringSwr.serverData.version).toBe(1);
    expect(executor.calls).toHaveLength(2);
    await Promise.resolve();
    await Promise.resolve();
    const afterSwr = manager.snapshot<{ version: number }>(key);
    expect(afterSwr.isSuccess() && afterSwr.serverData.version).toBe(2);
    expect(notifications).toHaveBeenCalled();
    unsub3();

    // 3) Remount after full expiry (t + 90s + 200s > ttlSec+swrSec): clears stale to Loading and refetches
    nowMs += 200_000;
    manager.ensureQuery({ key, tags: ['stats'], request: req });
    const unsub4 = manager.subscribe(key, () => {});
    expect(manager.snapshot(key).isLoading()).toBe(true);
    expect(executor.calls).toHaveLength(3);
    await Promise.resolve();
    await Promise.resolve();
    const afterExpiry = manager.snapshot<{ version: number }>(key);
    expect(afterExpiry.isSuccess() && afterExpiry.serverData.version).toBe(3);
    unsub4();
  });

  it('supports explicit invalidation (key, action, tags) and clears everything on user switch, logout, and 401', async () => {
    let seq = 0;
    let unauthorizedNext = false;
    const executor = new TestExecutor((opts) => {
      seq += 1;
      if (unauthorizedNext) {
        unauthorizedNext = false;
        return Promise.resolve({ requestHash: opts.requestHash, error: { code: 'SERVER_ACTION_UNAUTHORIZED' } });
      }
      return Promise.resolve({
        requestHash: opts.requestHash,
        output: { seq, action: opts.request.actionName },
        clientCache: { ttlSec: 300 },
      });
    });
    const manager = new ServerDataManager(executor);
    manager.setUserScope('alice');

    const reqA = { fullId: '@acme/app@1.0.0/profile/server', actionName: 'me', input: {} };
    const keyA = '@acme/app@1.0.0/profile/server/me#{}';
    const reqB = { fullId: '@acme/app@1.0.0/profile/server', actionName: 'alerts', input: {} };
    const keyB = '@acme/app@1.0.0/profile/server/alerts#{}';

    manager.ensureQuery({ key: keyA, tags: ['profile'], request: reqA });
    manager.ensureQuery({ key: keyB, tags: ['alerts'], request: reqB });
    const unsubA = manager.subscribe(keyA, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(executor.calls).toHaveLength(2);

    // Explicit invalidateKey refetches active entry A immediately
    manager.invalidateKey(keyA);
    await Promise.resolve();
    await Promise.resolve();
    expect(executor.calls).toHaveLength(3);

    // Explicit invalidateAction invalidates inactive entry B so it refetches on next ensureQuery
    manager.invalidateAction('@acme/app@1.0.0/profile/server', 'alerts');
    expect(executor.calls).toHaveLength(3);
    manager.ensureQuery({ key: keyB, tags: ['alerts'], request: reqB });
    await Promise.resolve();
    await Promise.resolve();
    expect(executor.calls).toHaveLength(4);

    // User switch (alice -> bob): clears inactive B from memory and resets active A to Loading + refetches
    const beforeSwitchCalls = executor.calls.length;
    manager.setUserScope('bob');
    expect(manager.snapshot(keyA).isLoading()).toBe(true);
    expect(() => manager.snapshot(keyB)).toThrow(/was not ensured/);
    await Promise.resolve();
    await Promise.resolve();
    expect(executor.calls.length).toBe(beforeSwitchCalls + 1);

    // Logout (bob -> null)
    manager.ensureQuery({ key: keyB, tags: ['alerts'], request: reqB });
    await Promise.resolve();
    await Promise.resolve();
    manager.setUserScope(null);
    expect(() => manager.snapshot(keyB)).toThrow(/was not ensured/);
    await Promise.resolve();
    await Promise.resolve();

    // 401 from another action automatically purges cached personal entries
    manager.ensureQuery({ key: keyB, tags: ['alerts'], request: reqB });
    await Promise.resolve();
    await Promise.resolve();
    unauthorizedNext = true;
    await manager.call({ fullId: '@acme/app@1.0.0/profile/server', actionName: 'save', input: {}, invalidates: [] });
    expect(() => manager.snapshot(keyB)).toThrow(/was not ensured/);
    unsubA();
  });

  it('preserves clientCache from SSR hydration seeds and parses Cache-Control in FetchServerActionExecutor', async () => {
    let nowMs = 500_000;
    const executor = new TestExecutor((opts) => Promise.resolve({
      requestHash: opts.requestHash,
      output: { fresh: true },
    }));
    const manager = new ServerDataManager(executor);
    manager.setClock(() => nowMs);

    const req = { fullId: '@acme/app@1.0.0/me/server', actionName: 'get', input: {} };
    const key = '@acme/app@1.0.0/me/server/get#{}';
    manager.seedQuery(key, new SuccessServerData({ fresh: false }), { ttlSec: 30 });
    manager.ensureQuery({ key, tags: [], request: req });
    expect(executor.calls).toHaveLength(0);
    expect((manager.snapshot<{ fresh: boolean }>(key) as SuccessServerData<{ fresh: boolean }>).serverData.fresh).toBe(false);

    // After 31s, seeded entry expires and refetches
    nowMs += 31_000;
    manager.ensureQuery({ key, tags: [], request: req });
    expect(executor.calls).toHaveLength(1);
    await Promise.resolve();
    await Promise.resolve();
    expect((manager.snapshot<{ fresh: boolean }>(key) as SuccessServerData<{ fresh: boolean }>).serverData.fresh).toBe(true);

    // Verify FetchServerActionExecutor extracts clientCache from Cache-Control
    class MockFetchExecutor extends FetchServerActionExecutor {
      constructor(private readonly responder: () => Promise<Response>) {
        super(new JsonClientSerializer());
        (this as unknown as { fetchImpl: typeof fetch }).fetchImpl = () => this.responder();
      }
    }
    const fetchExec = new MockFetchExecutor(() => Promise.resolve(new Response(JSON.stringify({ ok: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=45, stale-while-revalidate=90' },
    })));
    const result = await fetchExec.executeServerAction<{ ok: number }>({
      request: req,
      requestHash: key,
    });
    expect(result.output).toEqual({ ok: 1 });
    expect(result.clientCache).toEqual({ ttlSec: 45, swrSec: 90 });

    // notifyAuthChange is safe in non-browser environment too
    expect(AUTH_CHANGE_EVENT).toBe('mosetta:auth-change');
    expect(() => notifyAuthChange(null)).not.toThrow();
  });
});
