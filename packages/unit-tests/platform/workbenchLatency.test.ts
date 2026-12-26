import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  IdentityDelegation,
  IdentityService,
  IdentitySessionManager,
  MemoryIdentitySessions,
} from '../../identity/src/identity';
import type { IIdentityRequestCaller } from '../../identity/src/identity';
import {
  MemoryRegistry,
  REGISTRY_MIGRATIONS,
  SqlContentManifest,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlResourceOwnership,
  SqlResourceReadGuard,
} from '../../tenancy/src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import type { IStoreConnector } from '../../stores/src/stores';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { RolePolicy } from '../../server-action/src/access/access';
import { BROWSER_SESSION_COOKIE } from '../../server-action/src/core/core';
import { CONTENT_GENERATION_HEADER } from '../../router/src/core/verdictTypes';
import { FactoryGate } from '../../server/src/FactoryGate';
import type { IExecutionTarget } from '../../server/src/FactoryGate';
import { IdentityHostAccess, IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import { hostExecutionOf, serveHost } from '../../host-platform/src/host';
import type { IHostCallbackIdentity, IHostConfig } from '../../host-platform/src/host';
import { MaterializedProjectAuthorization } from '../../host-platform/src/authorities/resourceAuthority';
import { portableProjectMemoryController } from '../../host-platform/src/authorities/projectMemory/projectMemoryRuntime';
import { FixedCredentialStoreReadAuthority, ResourceStoreCapability } from '../../host-platform/src/authorities/resourceStore';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import {
  SERVICES_PATH,
  SealedServiceConnections,
  invalidateServiceConnections,
  onServiceConnectionsMutated,
  serviceCallFor,
} from '../../services/src/services';
import type { IHeldValues, IServiceConnection, IServiceConnections, IServicesHost } from '../../services/src/protocolEntry';

const openDbs: DatabaseSync[] = [];
function openCountingRegistry(): { readonly sql: ISqlDatabase; readonly queries: () => number; readonly reset: () => void } {
  const raw = new DatabaseSync(':memory:');
  openDbs.push(raw);
  for (const m of REGISTRY_MIGRATIONS) raw.exec(m.sql);
  let count = 0;
  const stmt = (sqlText: string, vals: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next) => stmt(sqlText, next),
    first: <T>() => {
      count += 1;
      return Promise.resolve((raw.prepare(sqlText).get(...vals as never[]) as T | undefined) ?? null);
    },
    all: <T>() => {
      count += 1;
      return Promise.resolve({ results: raw.prepare(sqlText).all(...vals as never[]) as T[] });
    },
    run: () => {
      count += 1;
      return Promise.resolve({ meta: { changes: Number(raw.prepare(sqlText).run(...vals as never[]).changes) } });
    },
    sync: () => {
      count += 1;
      return { meta: { changes: Number(raw.prepare(sqlText).run(...vals as never[]).changes) } };
    },
  });
  return {
    sql: {
      prepare: (sqlText) => stmt(sqlText),
      batch: (statements) => {
        raw.exec('BEGIN');
        try {
          const results = statements.map((one) => (one as ReturnType<typeof stmt>).sync());
          raw.exec('COMMIT');
          return Promise.resolve(results);
        } catch (err) {
          raw.exec('ROLLBACK');
          return Promise.reject(err instanceof Error ? err : new Error('batch failed'));
        }
      },
    },
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  invalidateServiceConnections();
  vi.restoreAllMocks();
});

const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:pm0051', ttlSeconds: 60 });
let keys: AccessKeyRepository;

beforeAll(async () => {
  keys = new AccessKeyRepository(
    { keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'pm0051-key' }] },
    'pm0051-key',
  );
});

function makeCaller(projectId: string, options: { cacheable?: boolean; expiresAtMs?: number } = {}): IIdentityRequestCaller {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  return {
    proof: {
      issuer: 'https://root.test',
      audience: 'mosetta:pm0051',
      personId: 'user-1',
      sessionId: 'sess-1',
      tokenId: 'tok-1',
      kind: 'session',
      via: [],
      issuedAt: nowSec,
      expiresAt: nowSec + 600,
    },
    person: { id: 'user-1', via: 'https://oidc.test', login: 'owner@test' },
    current: {
      cacheable: options.cacheable ?? true,
      personId: 'user-1',
      sessionId: 'sess-1',
      tokenId: 'tok-1',
      audience: 'mosetta:pm0051',
      kind: 'session',
      projectId,
      accessRevision: 1,
      scopeIds: ['common'],
      may: [{ projectId, permission: 'content.read', scopeId: 'common' }],
      checkedAtMs: nowMs,
      expiresAtMs: options.expiresAtMs ?? nowMs + 60_000,
    },
  };
}

describe('PM-0051 Workbench HTML & ServerAction latency fixes', () => {
  it('Fix 1: runs bootstrapDefaultServices via waitUntil without blocking GET /workbench, skips handleServices JSON, and does 0 DB reads on repeat F5', async () => {
    const unique = crypto.randomUUID().slice(0, 8);
    const origin = `https://wb-${unique}.test`;
    const publisher = `https://pub-${unique}.test`;
    const brand = 'assistant';
    const declinedSpy = vi.fn(() => Promise.resolve(new Set<string>([brand])));
    const listSpy = vi.fn(() => Promise.resolve([] as IServiceConnection[]));
    const getSpy = vi.fn(() => Promise.resolve(null));
    const connections: IServiceConnections = {
      list: listSpy,
      get: getSpy,
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(false),
      decline: () => Promise.resolve(),
      declined: declinedSpy,
    };
    const identity: IHostCallbackIdentity = {
      caller: vi.fn(() => Promise.resolve(makeCaller('proj-1'))),
      callbackCaller: vi.fn(() => Promise.resolve(makeCaller('proj-1'))),
      delegate: vi.fn(() => Promise.reject(new Error('unexpected delegate'))),
    };
    const services: IServicesHost = {
      secret: 'test-secret',
      connections,
      installations: null,
      fetch: () => Promise.resolve(new Response(JSON.stringify({ services: [] }), { status: 200 })),
      runAction: null,
      defaults: [{ publisher, brand }],
    };
    const call = serviceCallFor(identity, undefined, { projectId: 'proj-1', origin, services });

    // Direct defaultsBootstrap call #1: checks declined once, skips handleServices JSON (list() never called)
    const first = await call(new Request(`${origin}${SERVICES_PATH}`), () => Promise.resolve(new Response('ok')), { defaultsBootstrap: true });
    expect(first?.status).toBe(200);
    expect(declinedSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledTimes(0);

    // Repeat defaultsBootstrap call #2 (simulating F5): 0 DB reads because default is already satisfied in process cache
    const second = await call(new Request(`${origin}${SERVICES_PATH}`), () => Promise.resolve(new Response('ok')), { defaultsBootstrap: true });
    expect(second?.status).toBe(200);
    expect(declinedSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(listSpy).toHaveBeenCalledTimes(0);

    // Verify serveHost runs defaultsBootstrap via serviceCall (0 DB reads on repeat F5 once satisfied) and reports gate;dur=
    const serviceCallSpy = vi.fn((req: Request, run: (inward: Request) => Promise<Response>, opts?: { readonly defaultsBootstrap?: boolean }) => call(req, run, opts));
    const config: IHostConfig = {
      projectId: 'proj-1',
      providers: [],
      providerOrigin: 'https://code.test/',
      publicOrigin: origin,
      sessionSecret: 'sec',
      authOrigin: null,
      loader: null,
      translator: null,
      platformDomain: null,
      people: new Map(),
      editPages: ['/workbench'],
      defaultServices: [{ publisher, brand }],
      identity: {
        caller: () => Promise.resolve(makeCaller('proj-1')),
        inward: (r) => Promise.resolve(r),
        browserSession: () => Promise.resolve(null),
        interactive: () => Promise.resolve(null),
      },
      serviceCall: serviceCallSpy,
    };
    const runner = {
      fetch: vi.fn(() => Promise.resolve(new Response('<html>workbench</html>', { status: 200, headers: { 'content-type': 'text/html' } }))),
    } as unknown as FactoryGate;
    const htmlRes = await serveHost(
      new Request(`${origin}/workbench`, { headers: { accept: 'text/html' } }),
      config,
      runner,
      undefined,
    );
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toBe('<html>workbench</html>');
    expect(htmlRes.headers.get('server-timing')).toContain('gate;dur=');
    expect(serviceCallSpy).toHaveBeenCalledTimes(1);
    expect(serviceCallSpy.mock.calls[0]?.[2]).toEqual({ defaultsBootstrap: true });
    // Still 0 additional DB reads since defaultsSatisfied was populated earlier
    expect(declinedSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(listSpy).toHaveBeenCalledTimes(0);
  });

  it('Fix 2: caches service connection brands per project (0 SQL for built-in actions), coalesces cold reads, and invalidates synchronously on connect/disconnect', async () => {
    const projectId = `proj-svc-${crypto.randomUUID().slice(0, 8)}`;
    const stored = new Map<string, string>();
    let heldNamesCalls = 0;
    const values: IHeldValues = {
      heldNames: async () => {
        heldNamesCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return [...stored.keys()];
      },
      held: (_pid, name) => Promise.resolve(stored.get(name) ?? null),
      hold: (_pid, name, value) => {
        stored.set(name, value);
        return Promise.resolve();
      },
      release: (_pid, name) => Promise.resolve(stored.delete(name)),
    };
    const mutated: string[] = [];
    const unsub = onServiceConnectionsMutated((pid) => mutated.push(pid));
    try {
      const conn = new SealedServiceConnections({ values, projectId, cacheMs: 60_000 });

      // 4 concurrent built-in ServerAction lookups coalesce into 1 heldNames query
      const concurrent = await Promise.all([
        conn.get('@mosetta/editor'),
        conn.get('@mosetta/editor'),
        conn.get('@mosetta/editor'),
        conn.get('@mosetta/editor'),
      ]);
      expect(concurrent).toEqual([null, null, null, null]);
      expect(heldNamesCalls).toBe(1);

      // Subsequent built-in lookups make 0 SQL queries
      expect(await conn.get('@mosetta/editor')).toBeNull();
      expect(await conn.get('@mosetta/cabinet')).toBeNull();
      expect(heldNamesCalls).toBe(1);

      // Connecting a service synchronously invalidates cache & notifies cluster listeners
      const serviceConn: IServiceConnection = {
        brand: '@mosetta/assistant',
        publisher: 'https://assistant.test',
        version: '1.0.0',
        installation: 'ins_1',
        key: 'msi_secret',
        grant: [],
        at: '2026-12-11T00:00:00Z',
        by: 'owner',
      };
      await conn.put(serviceConn);
      expect(mutated).toContain(projectId);
      const found = await conn.get('@mosetta/assistant');
      expect(found?.brand).toBe('@mosetta/assistant');
      expect(heldNamesCalls).toBe(2);

      // Disconnecting synchronously invalidates cache so stale connection is never returned
      await conn.remove('@mosetta/assistant');
      expect(await conn.get('@mosetta/assistant')).toBeNull();
      expect(heldNamesCalls).toBe(3);

      // External cross-node invalidation clears cache immediately
      expect(await conn.get('@mosetta/editor')).toBeNull();
      expect(heldNamesCalls).toBe(3);
      invalidateServiceConnections(projectId);
      expect(await conn.get('@mosetta/editor')).toBeNull();
      expect(heldNamesCalls).toBe(4);
    } finally {
      unsub();
    }
  });

  it('Fix 3a: memoizes IdentityHostAccess.caller() and browserAccess strictly within one Request (0 cross-request caching and respects expiry)', async () => {
    let now = Math.floor(Date.now() / 1000) * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const seconds = () => Math.floor(now / 1000);
    const registry = new MemoryRegistry();
    const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice', login: 'Alice' });
    await registry.setProjectLimit(alice, 5);
    const made = await registry.create({ subdomain: 'shop', owner: alice, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const project = made.project;
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
    const opened = await manager.open({
      personId: alice.id,
      kind: 'session',
      label: 'browser-test',
    });
    const verifier = new AccessPassVerifier(policy, keys, seconds);
    const sourceReads = vi.fn(async (personId: string, projectId: string) => {
      const state = await registry.roleState(projectId);
      const may = new RolePolicy(projectId, state!.roles, state!.scopeIds, SITE_PERMISSIONS)
        .expand(state!.members.filter((m) => m.userId === personId).map(({ roleId }) => ({ roleId })));
      return {
        projectId,
        accessRevision: state!.revision,
        scopeIds: state!.scopeIds,
        may,
        operations: SITE_PERMISSIONS,
        checkedAtMs: now,
        expiresAtMs: now + 5_000,
      };
    });
    const current = new CurrentProjectAccess(sessions, sessions, { read: sourceReads }, () => now, 5_000);
    const identity = new CurrentIdentity(sessions, sessions, () => now);
    const service = new IdentityService(keys, verifier, identity, current, manager, {
      person: (id) => Promise.resolve(id === alice.id ? alice : null),
    });
    const delegation = new IdentityDelegation(policy, keys, verifier, identity, current, { read: sourceReads }, sessions, seconds);
    const currentSpy = vi.fn((token: string, projectId: string, fresh?: boolean) => IdentityReplies.capture(() => service.current(token, projectId, { fresh })));
    const browserAccessSpy = vi.fn(() => Promise.resolve({ ok: true as const, value: opened.accessToken }));
    const unsupported = () => Promise.reject(new Error('unsupported'));
    const binding: IIdentityServiceBinding = {
      publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
      current: currentSpy,
      profile: (token) => IdentityReplies.capture(() => service.profile(token)),
      delegate: (token, selection) => IdentityReplies.capture(() => delegation.issue(token, selection)),
      browserAccess: browserAccessSpy, refresh: unsupported, redeemBrowser: unsupported, prepareBrowser: unsupported,
      completeBrowser: unsupported, revokeBrowser: unsupported,
    };
    const env = { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, AUTHORIZATION_TTL_MS: '5000', IDENTITY_AUTHORITY: binding };

    // Request #1 (first-party browser cookie): caller() + callbackCaller() + inward() + delegate() call browserAccess & current only ONCE
    const cookieVal = 'a'.repeat(43);
    const req1 = new Request('https://shop.test/api/server-action/a@1.0.0/t/server/act', {
      method: 'POST',
      headers: {
        origin: 'https://shop.test',
        cookie: `${BROWSER_SESSION_COOKIE}=${cookieVal}`,
      },
    });
    const host1 = new IdentityHostAccess(req1, project.id, env);
    expect((await host1.caller())?.person.id).toBe(alice.id);
    expect((await host1.callbackCaller())?.person.id).toBe(alice.id);
    await host1.inward(req1);
    await host1.delegate({ via: 'tile:a', projects: [{ projectId: project.id }] });
    expect(browserAccessSpy).toHaveBeenCalledTimes(1);
    expect(currentSpy).toHaveBeenCalledTimes(1);

    // Request #2 (separate Request): new IdentityHostAccess calls browserAccess fresh (0 cross-request cookie cache)
    const req2 = new Request('https://shop.test/api/server-action/a@1.0.0/t/server/act', {
      method: 'POST',
      headers: {
        origin: 'https://shop.test',
        cookie: `${BROWSER_SESSION_COOKIE}=${cookieVal}`,
      },
    });
    const host2 = new IdentityHostAccess(req2, project.id, env);
    expect((await host2.caller())?.person.id).toBe(alice.id);
    expect(browserAccessSpy).toHaveBeenCalledTimes(2);

    // Expiry inside same Request forces a fresh authority.current check
    now += 6_000;
    expect((await host2.caller())?.person.id).toBe(alice.id);
    expect(currentSpy).toHaveBeenCalledTimes(2);
  });

  it('Fix 3b: hostExecutionOf resolves grants declaratively from capabilities/optionalCapabilities, enforces capabilityPolicy, and gives new read-only actions an automatic fast path', async () => {
    const projectId = 'proj-exec';
    const bindStore = vi.fn(() => Promise.resolve({ fetch: () => Promise.resolve(new Response('ok')) }));
    const policyBind = vi.fn(() => Promise.resolve(null));
    const delegate = vi.fn(() => Promise.resolve({ accessToken: 'a.b.c', expiresAt: Math.floor(Date.now() / 1000) + 60 }));
    const identityPort: IHostCallbackIdentity = {
      callbackCaller: () => Promise.resolve(makeCaller(projectId)),
      delegate,
      forward: (_req, send) => send(new Request('https://shop.test/internal', { headers: { authorization: 'Bearer tok' } })),
    };
    const ctx = {
      exports: {
        CallerOutbound: vi.fn(() => ({ fetch: () => Promise.resolve(new Response('ok')) })),
        StoreCapability: vi.fn(() => ({ fetch: () => Promise.resolve(new Response('ok')) })),
      },
    };
    const config = {
      projectId,
      resourceReadAuthority: { bindStore },
      contentSourcePolicy: { bind: policyBind },
    };
    const exec = hostExecutionOf(identityPort, config, ctx);

    // 1. actions.invoke only (e.g. readHomeMemory): skips bindStore, binds callback
    const memTarget: IExecutionTarget = {
      moduleId: '@mosetta/editor@0.0.115/memory/server',
      source: { store: 'provider-private', path: 'm.js' },
      endpoint: null,
      actionName: 'readHomeMemory',
      capabilities: ['actions.invoke'],
    };
    const memRes = await exec(new Request('https://shop.test/api/server-action/@mosetta/editor@0.0.115/memory/server/readHomeMemory', { method: 'POST' }), memTarget);
    expect(memRes).not.toBeInstanceOf(Response);
    expect(bindStore).not.toHaveBeenCalled();
    expect(delegate).toHaveBeenCalledTimes(1);
    expect(policyBind).toHaveBeenCalledTimes(1);

    // 2. content.read only (e.g. listPages): binds store, skips delegate & contentSourcePolicy.bind (callerOutbound = null)
    const listTarget: IExecutionTarget = {
      moduleId: '@mosetta/editor@0.0.115/content/server',
      source: { store: 'provider-private', path: 'c.js' },
      endpoint: null,
      actionName: 'listPages',
      capabilities: ['content.read'],
    };
    const listRes = await exec(new Request('https://shop.test/api/server-action/@mosetta/editor@0.0.115/content/server/listPages', { method: 'POST' }), listTarget);
    expect(listRes).not.toBeInstanceOf(Response);
    if (!(listRes instanceof Response)) {
      expect(listRes.callerOutbound).toBeNull();
      expect(listRes.store).toBeDefined();
    }
    expect(delegate).toHaveBeenCalledTimes(1);
    expect(policyBind).toHaveBeenCalledTimes(1);

    // 3. Brand-new read-only action on ANY palette with capabilities: [] -> automatic fast path without touching hostExecution.ts
    const customTarget: IExecutionTarget = {
      moduleId: '@acme/analytics@1.0.0/stats/server',
      source: { store: 'provider-private', path: 's.js' },
      endpoint: null,
      actionName: 'summary',
      capabilities: [],
    };
    const customRes = await exec(new Request('https://shop.test/api/server-action/@acme/analytics@1.0.0/stats/server/summary', { method: 'POST' }), customTarget);
    expect(customRes).not.toBeInstanceOf(Response);
    if (!(customRes instanceof Response)) {
      expect(customRes.callerOutbound).toBeNull();
      expect(customRes.store).toBeUndefined();
      expect(customRes.stripBlock).toBe(true);
    }
    expect(delegate).toHaveBeenCalledTimes(1);
    expect(policyBind).toHaveBeenCalledTimes(1);
    expect(bindStore).toHaveBeenCalledTimes(1);

    // 4. capabilityPolicy denying a required capability -> fail-closed 403 FORBIDDEN before isolate/grants run
    const strictExec = hostExecutionOf(identityPort, {
      ...config,
      capabilityPolicy: (_target, cap) => cap !== 'actions.invoke',
    }, ctx);
    const deniedRes = await strictExec(new Request('https://shop.test/api/server-action/@mosetta/editor@0.0.115/memory/server/readHomeMemory', { method: 'POST' }), memTarget);
    expect(deniedRes).toBeInstanceOf(Response);
    if (deniedRes instanceof Response) {
      expect(deniedRes.status).toBe(403);
      const body = await deniedRes.json() as { error: { code: string; capability: string } };
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.capability).toBe('actions.invoke');
    }
    expect(delegate).toHaveBeenCalledTimes(1);

    // 5. capabilityPolicy denying an optional capability -> executes cleanly without that grant
    const optionalTarget: IExecutionTarget = {
      moduleId: '@acme/analytics@1.0.0/stats/server',
      source: { store: 'provider-private', path: 's.js' },
      endpoint: null,
      actionName: 'preview',
      capabilities: ['content.read'],
      optionalCapabilities: ['actions.invoke', 'block.settings'],
    };
    const degradedRes = await strictExec(new Request('https://shop.test/api/server-action/@acme/analytics@1.0.0/stats/server/preview', { method: 'POST' }), optionalTarget);
    expect(degradedRes).not.toBeInstanceOf(Response);
    if (!(degradedRes instanceof Response)) {
      expect(degradedRes.store).toBeDefined();
      expect(degradedRes.callerOutbound).toBeNull();
      expect(degradedRes.stripBlock).toBeUndefined();
    }
    expect(delegate).toHaveBeenCalledTimes(1);

    // 6. Legacy manifest fallback (capabilities: undefined) preserves both grants
    const legacyTarget: IExecutionTarget = {
      moduleId: '@legacy/pkg@1.0.0/tile/server',
      source: { store: 'provider-private', path: 'l.js' },
      endpoint: null,
      actionName: 'oldAction',
    };
    const legacyRes = await exec(new Request('https://shop.test/api/server-action/@legacy/pkg@1.0.0/tile/server/oldAction', { method: 'POST' }), legacyTarget);
    expect(legacyRes).not.toBeInstanceOf(Response);
    if (!(legacyRes instanceof Response)) {
      expect(legacyRes.store).toBeDefined();
      expect(legacyRes.callerOutbound).not.toBeNull();
    }
    expect(delegate).toHaveBeenCalledTimes(2);
    expect(policyBind).toHaveBeenCalledTimes(2);
  });

  it('Fix 3c: _workbench/all.json returns both pages and prefabs in one batch authorization with strict scope filtering', async () => {
    const { sql: db } = openCountingRegistry();
    const registry = new SqlRegistry(db);
    const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice-all', login: 'Alice' });
    await registry.setProjectLimit(alice, 5);
    const made = await registry.create({ subdomain: 'allsite', owner: alice, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const projectId = made.project.id;
    const secretScope = await registry.createScope(projectId, { title: 'Secret' });
    if (!secretScope.ok) throw new Error(secretScope.code);

    const manifests = new SqlContentManifest(db);
    const ownership = new SqlResourceOwnership(db);
    await ownership.seed([
      { projectId, resourceId: 'r-p1', incarnation: 'inc-1', kind: 'pages', lookupKey: 'pages/home', scopeId: 'common', accessVersion: 1 },
      { projectId, resourceId: 'r-p2', incarnation: 'inc-2', kind: 'pages', lookupKey: 'pages/hidden', scopeId: secretScope.scope.id, accessVersion: 1 },
      { projectId, resourceId: 'r-pf1', incarnation: 'inc-3', kind: 'prefabs', lookupKey: 'prefabs/hero', scopeId: 'common', accessVersion: 1 },
    ]);
    await db.prepare(
      'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, \'pages\', \'home\', 1, 2, 0, 0)',
    ).bind(projectId, 'r-p1').run();
    await db.prepare(
      'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, created_at_ms) VALUES (?, ?, 1, \'published\', \'pages/home/1.json\', \'sha\', \'/\', 1)',
    ).bind(projectId, 'r-p1').run();
    await db.prepare(
      'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, \'pages\', \'hidden\', 1, 2, 0, 0)',
    ).bind(projectId, 'r-p2').run();
    await db.prepare(
      'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted) VALUES (?, ?, \'prefabs\', \'hero\', 1, 2, 0, 0)',
    ).bind(projectId, 'r-pf1').run();

    const sessions = new SqlIdentitySessions(db);
    const manager = new IdentitySessionManager(policy, keys, sessions);
    const program = await manager.open({
      personId: alice.id,
      kind: 'program',
      label: 'common-only',
      grant: { id: crypto.randomUUID(), ceiling: [{ projectId, permission: 'content.read', scopeId: 'common' }] },
    });
    const verifier = new AccessPassVerifier(policy, keys);
    const primary = new SqlResourceReadGuard(db);
    const catalogues = new SqlProjectResourceCatalogues(db);
    const sourceKey = 'd'.repeat(64);
    await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);
    const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })));
    const codeProviders: IStoreConnector[] = [{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
    const source = new MaterializedProjectAuthorization(catalogues, registry, sourceKey, () => codeProviders, permissions);
    const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, 60_000);
    const proof = await verifier.verify(program.accessToken);
    const fresh = await current.readForMutation(proof, projectId);
    const authority = await FixedCredentialStoreReadAuthority.resume(projectId, program.accessToken, verifier, current, primary, fresh, new CurrentIdentity(sessions, sessions));
    const cap = new ResourceStoreCapability(
      { provider: { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://content.test/' } }, mode: 'read' },
      authority,
      primary,
      () => Promise.resolve(new Response(null, { status: 404 })),
      manifests,
    );

    const res = await cap.get('_workbench/all.json');
    expect(res.status).toBe(200);
    const body = await res.json() as { pages: { name: string; livePattern: string | null }[]; prefabs: { name: string }[] };
    expect(body.pages.map((p) => p.name)).toEqual(['home']);
    expect(body.pages[0].livePattern).toBe('/');
    expect(body.prefabs.map((p) => p.name)).toEqual(['hero']);
  });

  it('Fix 4: FactoryGate without mosaicCache (VPS mode) uses conditional manifest fetch and forwards CONTENT_GENERATION_HEADER', async () => {
    let manifestHits = 0;
    const seenHeaders: string[] = [];
    const manifest = {
      version: 1,
      revision: 3,
      generation: 'gen-abc123',
      config: {},
      icon: null,
      routes: [{ pattern: '/workbench', name: 'workbench', rev: 1 }],
      gone: [],
      prefabs: {},
      roots: { v: 1, pages: { workbench: { root: '@mosetta/editor@0.0.1/page', refs: [] } }, prefabs: {} },
    };
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (url.endsWith('/manifest.json') && url.startsWith('https://content.test/')) {
        manifestHits++;
        if (reqHeaders.get('if-none-match') === '"etag-gen-3"') {
          return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"etag-gen-3"' } }));
        }
        return Promise.resolve(new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-gen-3"' } }));
      }
      if (url.endsWith('/index.json')) {
        return Promise.resolve(new Response(JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.1', versions: ['0.0.1'] } } }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"idx-1"' },
        }));
      }
      if (url.endsWith('/@mosetta/editor@0.0.1/manifest.json')) {
        return Promise.resolve(new Response(JSON.stringify({
          version: 1,
          pkg: '@mosetta/editor',
          release: '0.0.1',
          entities: [{
            id: '@mosetta/editor@0.0.1/page/ssr',
            reference: { namespace: '@mosetta/editor', name: 'page', version: '0.0.1', type: 'ssr' },
            file: '@mosetta/editor@0.0.1/page/page.ssr.mjs',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json', etag: '"rel-1"' } }));
      }
      if (url.endsWith('/@mosetta/editor@0.0.1/page/page.ssr.mjs')) {
        return Promise.resolve(new Response('export default { render: () => "ok" };', { status: 200, headers: { 'content-type': 'application/javascript' } }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const loader = {
      get: () => ({
        getEntrypoint: () => ({
          fetch: (req: Request) => {
            seenHeaders.push(req.headers.get(CONTENT_GENERATION_HEADER) ?? 'NONE');
            return Promise.resolve(new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
          },
        }),
      }),
    };
    const providers = [
      { name: 'pub', store: 'public-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/pub/' } },
      { name: 'priv', store: 'private-code' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://code.test/priv/' } },
      { name: 'content', store: 'content' as const, intent: 'read' as const, connector: { transport: 'web' as const, url: 'https://content.test/' } },
    ];
    // mosaicCache = null (VPS mode)
    const gate = new FactoryGate(loader, 'https://code.test/pub/', fetchImpl, providers, null, 'vps-test', 10_000);
    const res1 = await gate.fetch(new Request('https://site.test/workbench'));
    const res2 = await gate.fetch(new Request('https://site.test/workbench'));
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(seenHeaders).toEqual(['"etag-gen-3"', '"etag-gen-3"']);
    expect(manifestHits).toBe(2);
    expect(res2.headers.get('server-timing')).not.toContain('content=none');
  });

  it('Fix 4b: VpsMutableObjects.readManifest warm path executes 1 SQL query instead of 3', async () => {
    const { VpsMutableObjects } = await import('../../vps/src/vpsMutableObjects');
    const { signRequest } = await import('../../stores/src/stores');
    const { sql, queries, reset } = openCountingRegistry();
    const registry = new SqlRegistry(sql);
    const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice-vps', login: 'Alice' });
    await registry.setProjectLimit(alice, 5);
    const made = await registry.create({ subdomain: 'vpsfast', owner: alice, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const project = made.project;
    const storagePrefix = `projects/${project.id}/`;
    await sql.prepare('UPDATE projects SET ready = 1, storage_prefix = ? WHERE id = ?').bind(storagePrefix, project.id).run();
    const manifestObj = { version: 1, revision: 2, generation: 'gen-2', config: {}, icon: null, routes: [], gone: [], prefabs: {}, roots: { v: 1, pages: {}, prefabs: {} } };
    await sql.prepare(
      'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, manifest_etag, updated_at_ms) VALUES (?, 2, \'gen-2\', \'{}\', 2, \'"m-2"\', 1000)',
    ).bind(project.id).run();
    const creds = { accessKeyId: 'AKID', secretAccessKey: 'SECRET' };
    const cfg = {
      env: { S3_MUTABLE_OBJECTS_SQL: '1' },
      s3Credentials: creds,
      s3InternalEndpoint: 'http://garage:3900',
      s3ProviderEndpoint: 'http://garage:3900',
      s3PublicEndpoint: 'http://garage:3900',
      s3Region: 'garage',
      codeBucket: 'code',
      codePrivateBucket: 'code-private',
      projectsBucket: 'projects',
    } as never;
    const mutable = new VpsMutableObjects(cfg, sql, {
      fetch: () => Promise.resolve(new Response(null, { status: 404 })),
      now: Date.now,
    });
    await mutable.ready();
    const key = `${storagePrefix}manifest.json`;
    const bodyBytes = new TextEncoder().encode(JSON.stringify(manifestObj));
    await sql.prepare(
      'INSERT INTO vps_mutable_objects (bucket, object_key, body, etag, content_type, cache_control) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind('projects', key, bodyBytes, '"etag-2"', 'application/json; charset=utf-8', 'no-cache').run();

    const url = `http://garage:3900/projects/${key}`;
    const signedHeaders = await signRequest({ method: 'GET', url, credentials: creds });
    const signed = new Request(url, { method: 'GET', headers: { ...signedHeaders, 'if-none-match': '"etag-2"' } });
    reset();
    const res = await mutable.tryFetch(signed);
    expect(res?.status).toBe(304);
    expect(queries()).toBe(1);
  });

  it('Fix 3d: ensureProjectMemoryMigrated runs internal.migrate only once per project across repeated readHomeMemory calls', async () => {
    const { sql: db } = openCountingRegistry();
    const registry = new SqlRegistry(db);
    const alice = await registry.signIn({ issuer: 'https://oidc.test', subject: 'alice-mem-mig', login: 'Alice' });
    await registry.setProjectLimit(alice, 5);
    const made = await registry.create({ subdomain: 'memmig', owner: alice, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const projectId = made.project.id;
    await db.prepare('UPDATE projects SET ready = 1 WHERE id = ?').bind(projectId).run();
    const catalogues = new SqlProjectResourceCatalogues(db);
    const sourceKey = 'e'.repeat(64);
    await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);
    const sessions = new SqlIdentitySessions(db);
    const manager = new IdentitySessionManager(policy, keys, sessions);
    const program = await manager.open({
      personId: alice.id,
      kind: 'program',
      label: 'mem-read',
      grant: { id: crypto.randomUUID(), ceiling: [{ projectId, permission: 'content.read', scopeId: 'common' }] },
    });
    const verifier = new AccessPassVerifier(policy, keys);
    const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })));
    const codeProviders: IStoreConnector[] = [{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
    const migrateSpy = vi.fn(() => Promise.resolve());
    const internalRpc = {
      query: vi.fn(() => Promise.resolve({ columns: [], rows: [] })),
      batch: vi.fn(() => Promise.resolve([])),
      migrate: migrateSpy,
    };
    const policyRow = await db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').first<{ revision: number }>();
    const bound = {
      slot: 'content' as const,
      seal: { deploymentId: 'origin-policy-v1', revision: policyRow!.revision, pinId: '00000000000000000000000000000001' },
      admission: {
        mode: 'release' as const,
        moduleId: '@mosetta/editor@0.0.1/memory/server',
        source: { store: 'provider-private' as const, path: 'm.js', integrity: 'sha256-' + 'A'.repeat(43) + '=' },
        sourceUrl: 'https://code.test/m.js',
      },
    };
    const controller = portableProjectMemoryController(projectId, {
      database: db,
      verifier,
      ttlMs: 60_000,
      providers: () => codeProviders,
      permissions,
      internalDatabase: () => internalRpc as never,
      sourcePolicy: { bind: () => Promise.resolve(null), check: () => Promise.resolve({} as never) },
    }, bound);
    const send = () => controller.fetch(new Request('https://memmig.test/__mosetta__/project-memory', {
      method: 'POST',
      headers: { authorization: `Bearer ${program.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'readHomeMemory', input: { journalLimit: 8 } }),
    }));
    const r1 = await send();
    const r2 = await send();
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(migrateSpy).toHaveBeenCalledTimes(1);
  });
});
