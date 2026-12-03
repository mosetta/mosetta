// Zero-DO VPS/Node integration proof test for Mosetta Layer 3 platform stack.
// Proves @mosetta/tenancy, @mosetta/auth-service, and @mosetta/host-platform run end-to-end on
// pure Node + node:sqlite with ZERO Cloudflare Durable Objects, ZERO cloudflare:workers imports,
// and ZERO workerd DO bindings.
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityAuthorizationCodes,
  IdentitySecrets,
} from '../../identity/src/identity';
import {
  AUTH_INTERNAL_PREFIX,
  AuthHttpClient,
  AuthServiceHttp,
  BrowserSessionLocator,
  IdentityReplies,
  SqlBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  identityConsumerOf,
  identityVerifierOf,
} from '../../auth-service/src/auth-service';
import type { IIdentityRuntime } from '../../auth-service/src/auth-service';
import {
  INTERNAL_SECRET_HEADER,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '../../host-platform/src/host-platform';
import { serveHost } from '../../host-platform/src/host';
import type { IHostConfig, IRateLimiter } from '../../host-platform/src/host';
import type { IBuildCoordinator, IBuilderJob } from '../../host-platform/src/platform';
import { REGISTRY_MIGRATIONS, SqlRegistry, SqlResourceOwnership } from '../../tenancy/src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import { CODE_IO_ORIGIN, databaseOf } from '../../server-action/src/server/server';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '../../server-action/src/server/server';
import { HostContextCodec, IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import type { FactoryGate, IExecutionTarget, TDatabaseGrant } from '../../server/src/FactoryGate';

// ---- Portable Node SQLite adapters (Layer 1 VPS stand-ins, zero Cloudflare DOs) ----

function toSqlInput(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error(`unsupported SQLite parameter type: ${typeof value}`);
}

/** Portable ISqlDatabase over node:sqlite (replaces Cloudflare D1 / Registry DO). */
function createNodeSqlDatabase(raw: DatabaseSync): ISqlDatabase {
  const make = (sql: string, params: SQLInputValue[] = []): ISqlStatement & { runSync(): { meta: { changes: number } } } => ({
    bind: (...next: unknown[]) => make(sql, next.map(toSqlInput)),
    first: <T>() => Promise.resolve((raw.prepare(sql).get(...params) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: raw.prepare(sql).all(...params) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(raw.prepare(sql).run(...params).changes) } }),
    runSync: () => ({ meta: { changes: Number(raw.prepare(sql).run(...params).changes) } }),
  });
  return {
    prepare: (sql) => make(sql),
    batch: (statements) => {
      raw.exec('BEGIN');
      try {
        const results = statements.map((stmt) => (stmt as ReturnType<typeof make>).runSync());
        raw.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error) {
        raw.exec('ROLLBACK');
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** Applies REGISTRY_MIGRATIONS idempotently onto a pure node:sqlite DatabaseSync. */
function applyMigrations(raw: DatabaseSync, migrations: readonly IMigration[]): string[] {
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set(
    (raw.prepare('SELECT name FROM _mosetta_migrations').all() as { name: string }[]).map((row) => row.name),
  );
  const applied: string[] = [];
  for (const step of migrations) {
    if (done.has(step.name)) continue;
    raw.exec(step.sql);
    raw.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)').run(step.name, '2026-11-23T00:00:00Z');
    applied.push(step.name);
  }
  return applied;
}

/** Portable IDatabaseRpc over node:sqlite (replaces ProjectDatabase DO & DatabaseCapability). */
function createNodeDatabaseRpc(raw: DatabaseSync): IDatabaseRpc {
  const execOne = (sql: string, params: readonly unknown[]): IDatabaseQuery => {
    const bound = params.map(toSqlInput);
    if (bound.length === 0 && sql.split(';').filter((part) => part.trim().length > 0).length > 1) {
      raw.exec(sql);
      return { columns: [], rows: [], changes: 0, lastRowId: 0, rowsRead: 0, rowsWritten: 0 };
    }
    const stmt = raw.prepare(sql);
    const cols = stmt.columns().map((col) => col.name);
    if (cols.length > 0) {
      const records = stmt.all(...bound) as Record<string, unknown>[];
      const rows = records.map((record) => cols.map((name) => record[name]));
      return { columns: cols, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0 };
    }
    const result = stmt.run(...bound);
    const changes = Number(result.changes);
    return { columns: [], rows: [], changes, lastRowId: Number(result.lastInsertRowid), rowsRead: 0, rowsWritten: changes };
  };
  return {
    query: (sql, params) => Promise.resolve(execOne(sql, params)),
    batch: (statements: readonly IDatabaseStatement[]) => {
      raw.exec('BEGIN');
      try {
        const results = statements.map((stmt) => execOne(stmt.sql, stmt.params));
        raw.exec('COMMIT');
        return Promise.resolve(results);
      } catch (error) {
        raw.exec('ROLLBACK');
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    migrate: (migrations: readonly IMigration[]) => {
      raw.exec('BEGIN');
      try {
        const applied = applyMigrations(raw, migrations);
        raw.exec('COMMIT');
        return Promise.resolve(applied);
      } catch (error) {
        raw.exec('ROLLBACK');
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** Portable per-project SQLite pool injected via IHostConfig.databaseGrant (zero DOs). */
class NodeProjectDatabasePool {
  private readonly instances = new Map<string, { raw: DatabaseSync; rpc: IDatabaseRpc }>();

  rpcFor(projectId: string): IDatabaseRpc {
    let entry = this.instances.get(projectId);
    if (!entry) {
      const raw = new DatabaseSync(':memory:');
      raw.exec('PRAGMA foreign_keys = ON');
      entry = { raw, rpc: createNodeDatabaseRpc(raw) };
      this.instances.set(projectId, entry);
    }
    return entry.rpc;
  }

  grantFor(projectId: string): TDatabaseGrant {
    return () => this.rpcFor(projectId);
  }

  closeAll(): void {
    for (const { raw } of this.instances.values()) raw.close();
    this.instances.clear();
  }
}

/** Portable in-process sliding-window IRateLimiter (replaces Cloudflare VisitorLimiter DO). */
class InProcessRateLimiter implements IRateLimiter {
  private readonly windows = new Map<string, number[]>();

  readonly seenKeys: string[] = [];

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly nowMs: () => number = Date.now,
  ) {}

  limit(options: { key: string }): Promise<{ success: boolean }> {
    this.seenKeys.push(options.key);
    const now = this.nowMs();
    const cutoff = now - this.windowMs;
    const active = (this.windows.get(options.key) ?? []).filter((ts) => ts > cutoff);
    if (active.length >= this.maxRequests) {
      this.windows.set(options.key, active);
      return Promise.resolve({ success: false });
    }
    active.push(now);
    this.windows.set(options.key, active);
    return Promise.resolve({ success: true });
  }
}

/** Portable reverse-proxy IP extractor (reads x-forwarded-for, never requires cf-connecting-ip). */
const extractForwardedClientIp = (request: Request): string | undefined => {
  const first = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first || undefined;
};

/** Portable in-memory IBuildCoordinator (replaces Cloudflare Builder DO + Containers). */
class InMemoryBuildCoordinator implements IBuildCoordinator {
  readonly completed: { path: IBuilderJob['path']; version: string; bytes: number }[] = [];

  constructor(private readonly nowMs: () => number = Date.now) {}

  async run(job: IBuilderJob, admission: ICallerFetch): Promise<Response> {
    if (!['/build', '/build-sources'].includes(job.path) || !(job.body instanceof ArrayBuffer) || !job.version) {
      return new Response('invalid build job', { status: 403 });
    }
    const leaseUrl = new URL('/build', CODE_IO_ORIGIN);
    leaseUrl.searchParams.set('side', 'private');
    leaseUrl.searchParams.set('key', '');
    const leaseResponse = await admission.fetch(new Request(leaseUrl, { method: 'POST' }));
    if (!leaseResponse.ok) return leaseResponse;

    const lease = (await leaseResponse.json()) as { checkedAtMs?: number; deadlineMs?: number };
    const now = this.nowMs();
    if (!Number.isSafeInteger(lease.checkedAtMs) || !Number.isSafeInteger(lease.deadlineMs)
      || now < lease.checkedAtMs! || now >= lease.deadlineMs!) {
      return new Response('build authorization expired', { status: 403 });
    }

    this.completed.push({ path: job.path, version: job.version, bytes: job.body.byteLength });
    return Response.json(
      { ok: true, builder: 'node-in-memory', path: job.path, version: job.version, bytes: job.body.byteLength },
      { status: 200, headers: { 'x-mosetta-builder': job.version } },
    );
  }
}

// ---- Test suite ----

const SAMPLE_TARGET: IExecutionTarget = {
  moduleId: 'forms@1.0.0/submit/server',
  source: { store: 'provider-private', path: 'forms.js', integrity: 'sha256-forms' },
  endpoint: null,
};

describe('Zero-DO VPS/Node integration proof (no Cloudflare DO, no cloudflare:workers)', () => {
  const openDbs: DatabaseSync[] = [];
  const pools: NodeProjectDatabasePool[] = [];

  afterEach(() => {
    for (const db of openDbs.splice(0)) db.close();
    for (const pool of pools.splice(0)) pool.closeAll();
    vi.restoreAllMocks();
  });

  function openMigratedRegistryDb(): { raw: DatabaseSync; db: ISqlDatabase; applied: string[] } {
    const raw = new DatabaseSync(':memory:');
    openDbs.push(raw);
    const applied = applyMigrations(raw, REGISTRY_MIGRATIONS);
    return { raw, db: createNodeSqlDatabase(raw), applied };
  }

  function makeHostRunner(options: {
    executeAction?: boolean;
    onDatabaseGrant?: (grant: TDatabaseGrant | undefined) => void;
  } = {}) {
    const fetch = vi.fn(async (...args: Parameters<FactoryGate['fetch']>) => {
      options.onDatabaseGrant?.(args[7]);
      if (!options.executeAction) return new Response('ok', { status: 200 });
      const context = await args[8]!(args[0], SAMPLE_TARGET);
      if (context instanceof Response) return context;
      return Response.json({
        ok: true,
        caller: HostContextCodec.parseCaller(context.request.headers.get(IDENTITY_HEADER)),
      });
    });
    return { gate: { fetch } as unknown as FactoryGate, fetch };
  }

  async function buildPortableAuthStack(options: {
    nowMs?: () => number;
    leaseMs?: number;
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
    wrapRuntime?: (runtime: IIdentityRuntime) => void;
  } = {}) {
    const { raw, db } = openMigratedRegistryDb();
    const registry = new SqlRegistry(db);
    const owner = await registry.signIn({ issuer: 'https://oidc.vps.test', subject: 'sub-vps-alice', login: 'alice' });
    await registry.setProjectLimit(owner, 5);
    const created = await registry.create({ subdomain: 'vps-site', owner });
    if (!created.ok) throw new Error('expected project creation');
    const project = created.project;
    await registry.setStatus(project.id, 'active');
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(project.id);

    const catalogues = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), Date.now, 0);
    const providers = () => [{
      name: 'pub',
      source: 'host',
      store: 'public-code' as const,
      intent: 'read' as const,
      connector: { transport: 'web' as const, url: 'https://cdn.vps.test/' },
    }];
    const authzSource = new RegistryProjectAuthorization(registry, providers, catalogues);
    const consentSource = new RegistryIdentityConsent(registry, providers, catalogues, {
      projectsDomain: 'vps.test',
      platformDomain: 'platform.vps.test',
      cabinetOrigin: 'https://cabinet.platform.vps.test',
    });

    const internalSecret = 'vps-zero-do-internal-secret';
    const projectAuthHttp = new ProjectAuthorizationHttp({
      snapshot: (personId, projectId, fresh) => authzSource.read(personId, projectId, fresh),
      consentTemplates: (personId, resource) => consentSource.templates(personId, resource),
      browserOrigin: (origin, projectId) => consentSource.browser(origin, projectId),
    }, internalSecret);
    const projectAuthClient = new ProjectAuthorizationHttpClient({
      baseUrl: 'https://platform.internal',
      secret: internalSecret,
      fetch: { fetch: async (request) => (await projectAuthHttp.handle(request)) ?? new Response(null, { status: 404 }) },
    });

    const privateKey = {
      ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey),
      kid: 'vps-zero-do-k1',
    };
    const issuer = 'https://auth.platform.vps.test';
    const siteOrigin = 'https://vps-site.vps.test';
    const audience = 'mosetta:vps';
    const runtimeConfig = {
      db,
      binding: projectAuthClient,
      keys: new AccessKeyRepository({ keys: [privateKey] }, 'vps-zero-do-k1'),
      policy: new AccessPassPolicy({ issuer, audience }),
      cache: new CurrentProjectAccessCache(null, Date.now, 0),
      ttlMs: 0,
    };

    const runtime = createIdentityRuntime(runtimeConfig);
    if (options.wrapRuntime) options.wrapRuntime(runtime);

    const sessions = new SqlBrowserSessionStore(db, () => runtime, () => issuer, {
      nowMs: options.nowMs,
      leaseMs: options.leaseMs,
      waitTimeoutMs: options.waitTimeoutMs,
      pollIntervalMs: options.pollIntervalMs,
    });
    await sessions.ensureSchema();

    const authServer = new AuthServiceHttp({
      origin: issuer,
      internalSecret,
      runtime: () => runtime,
      sessions: () => sessions,
      invitations: (token) => createInvitationRuntime(runtimeConfig, token, 60_000),
      signInConfig: (current) => createSignInConfig(runtimeConfig, current, {
        issuer: 'https://oidc.vps.test',
        clientId: 'vps-oidc-client',
        clientSecret: 'vps-oidc-secret',
        cabinetOrigin: 'https://cabinet.platform.vps.test',
        sessions,
      }),
    });
    const authFetcher = { fetch: (request: Request) => authServer.handle(request) };
    const authClient = new AuthHttpClient({ baseUrl: issuer, secret: internalSecret, fetch: authFetcher });

    return {
      raw,
      db,
      registry,
      owner,
      project,
      issuer,
      siteOrigin,
      audience,
      internalSecret,
      runtime,
      runtimeConfig,
      sessions,
      authServer,
      authFetcher,
      authClient,
    };
  }

  it('migrates REGISTRY_MIGRATIONS on pure node:sqlite and executes SqlRegistry + SqlResourceOwnership.seedInitial atomically', async () => {
    const { raw, db, applied } = openMigratedRegistryDb();
    expect(applied.length).toBe(REGISTRY_MIGRATIONS.length);
    // Re-running migrations is a clean no-op.
    expect(applyMigrations(raw, REGISTRY_MIGRATIONS)).toEqual([]);

    const registry = new SqlRegistry(db);
    const owner = await registry.signIn({ issuer: 'https://oidc.vps.test', subject: 'sub-owner', login: 'Founder' });
    await registry.setProjectLimit(owner, 3);
    const created = await registry.create({ subdomain: 'alpha-store', owner });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const projectId = created.project.id;
    await registry.setStatus(projectId, 'active');
    expect((await registry.bySubdomain('alpha-store'))?.id).toBe(projectId);
    expect((await registry.bySubdomain('alpha-store'))?.ready).toBe(true);

    // Brand-new active project with ready = 0 (provisioning hold) accepts atomic batch seedInitial.
    raw.exec(
      'INSERT INTO projects (id, subdomain, namespace, status, ready, mode, storage_prefix, created_at) '
      + 'VALUES (\'boot-vps\', \'boot-vps\', \'boot-vps\', \'active\', 0, \'shared\', \'projects/boot-vps/\', \'2026-11-23T00:00:00Z\'); '
      + 'INSERT INTO project_scopes (project_id, id, title, title_key, created_at) '
      + 'VALUES (\'boot-vps\', \'common\', \'Common\', \'common\', \'2026-11-23T00:00:00Z\')',
    );
    expect((await registry.bySubdomain('boot-vps'))?.ready).toBe(false);

    const ownership = new SqlResourceOwnership(db);
    await ownership.seedInitial('boot-vps', [
      { projectId: 'boot-vps', resourceId: 'res-home', kind: 'pages', lookupKey: 'pages/home', incarnation: 'inc-home-1', scopeId: 'common', accessVersion: 1 },
      { projectId: 'boot-vps', resourceId: 'res-hero', kind: 'prefabs', lookupKey: 'prefabs/hero', incarnation: 'inc-hero-1', scopeId: 'common', accessVersion: 1 },
    ]);

    expect(await ownership.read('boot-vps', 'res-home')).toMatchObject({
      projectId: 'boot-vps',
      resourceId: 'res-home',
      kind: 'pages',
      lookupKey: 'pages/home',
      scopeId: 'common',
      accessVersion: 1,
      state: 'live',
    });
    expect(await ownership.lookup('boot-vps', 'prefabs', 'prefabs/hero')).toMatchObject({
      resourceId: 'res-hero',
      incarnation: 'inc-hero-1',
    });

    // Once project transitions to ready = 1, seedInitial fails closed without inserting any rows.
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run('boot-vps');
    expect((await registry.bySubdomain('boot-vps'))?.ready).toBe(true);
    await expect(ownership.seedInitial('boot-vps', [
      { projectId: 'boot-vps', resourceId: 'res-late', kind: 'pages', lookupKey: 'pages/late', incarnation: 'inc-late-1', scopeId: 'common', accessVersion: 1 },
    ])).rejects.toMatchObject({ status: 503 });
    expect(await ownership.read('boot-vps', 'res-late')).toBeNull();
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('runs per-project IDatabaseRpc over isolated node:sqlite instances with migrations, batch rollback, and D1-shaped databaseOf()', async () => {
    const pool = new NodeProjectDatabasePool();
    pools.push(pool);

    const dbA = databaseOf(pool.rpcFor('proj-alpha'));
    const dbB = databaseOf(pool.rpcFor('proj-beta'));
    const appMigrations: readonly IMigration[] = [
      { name: '001_items', sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, count INTEGER NOT NULL)' },
    ];

    expect(await dbA.migrate(appMigrations)).toEqual({ applied: ['001_items'] });
    expect(await dbA.migrate(appMigrations)).toEqual({ applied: [] });
    expect(await dbB.migrate(appMigrations)).toEqual({ applied: ['001_items'] });

    await dbA.batch([
      dbA.prepare('INSERT INTO items (slug, count) VALUES (?, ?)').bind('widget', 3),
      dbA.prepare('INSERT INTO items (slug, count) VALUES (?, ?)').bind('gadget', 7),
    ]);
    await dbB.prepare('INSERT INTO items (slug, count) VALUES (?, ?)').bind('widget', 99).run();

    // Constraint violation inside batch rolls back the entire transaction cleanly.
    await expect(dbA.batch([
      dbA.prepare('INSERT INTO items (slug, count) VALUES (?, ?)').bind('transient', 1),
      dbA.prepare('INSERT INTO items (slug, count) VALUES (?, ?)').bind('widget', 999),
    ])).rejects.toThrow();

    expect((await dbA.prepare('SELECT slug, count FROM items ORDER BY slug').all<{ slug: string; count: number }>()).results).toEqual([
      { slug: 'gadget', count: 7 },
      { slug: 'widget', count: 3 },
    ]);
    expect(await dbB.prepare('SELECT count FROM items WHERE slug = ?').bind('widget').first<number>('count')).toBe(99);
  });

  it('runs @mosetta/auth-service SqlBrowserSessionStore full CAS lifecycle on node:sqlite without DO or blockConcurrencyWhile', async () => {
    let exchangeCalls = 0;
    let refreshCalls = 0;
    let releaseExchange!: () => void;
    let releaseRefresh!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const s = await buildPortableAuthStack({
      pollIntervalMs: 5,
      waitTimeoutMs: 2_000,
      wrapRuntime: (runtime) => {
        const origBrowser = runtime.exchange.browser.bind(runtime.exchange);
        vi.spyOn(runtime.exchange, 'browser').mockImplementation(async (input) => {
          exchangeCalls += 1;
          await exchangeGate;
          return origBrowser(input);
        });
        const origRefresh = runtime.service.refresh.bind(runtime.service);
        vi.spyOn(runtime.service, 'refresh').mockImplementation(async (token) => {
          refreshCalls += 1;
          await refreshGate;
          return origRefresh(token);
        });
      },
    });

    // Mocked OIDC sign-in produces a verified person + root interactive session without WorkOS or Cloudflare.
    const rootTokens = await s.runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'VPS Root Browser' });
    const cookieA = 'a'.repeat(43);
    const cookieB = 'b'.repeat(43);
    const slotA = await BrowserSessionLocator.open(s.sessions, s.siteOrigin, cookieA);
    const slotB = await BrowserSessionLocator.open(s.sessions, s.siteOrigin, cookieB);
    const siblingTokens = await s.runtime.manager.open({ personId: s.owner.id, kind: 'session', label: 'VPS Sibling Tab' });
    IdentityReplies.value(await slotB.install(siblingTokens));

    // 1. Prepare login on slot A and simulate OIDC authorization code approval.
    const prepared = IdentityReplies.value(await slotA.prepare({ origin: s.siteOrigin, projectId: s.project.id, returnTo: '/workbench?tab=pages' }));
    const slotIdA = await IdentitySecrets.hash(JSON.stringify([s.siteOrigin, cookieA]));
    const loginRow = s.raw.prepare('SELECT verifier FROM browser_login WHERE slot_id = ?').get(slotIdA) as { verifier: string };
    const issuedCode = await s.runtime.codes.issue({
      mode: 'browser',
      clientId: 'browser:' + s.siteOrigin,
      redirectUri: s.siteOrigin + '/__mosetta__/identity/callback',
      personId: s.owner.id,
      sessionId: rootTokens.sessionId,
      label: 'VPS Site Browser',
      challenge: await IdentityAuthorizationCodes.challenge(loginRow.verifier),
      ceiling: null,
    });

    // 2. Concurrent duplicate callbacks serialize via SQL CAS: only ONE code exchange happens.
    const dup1 = slotA.complete(prepared.state, issuedCode.code);
    const dup2 = slotA.complete(prepared.state, issuedCode.code);
    const badCode = slotA.complete(prepared.state, 'z'.repeat(43));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(exchangeCalls).toBe(1);

    releaseExchange();
    const [res1, res2, resBad] = await Promise.all([dup1, dup2, badCode]);
    expect(exchangeCalls).toBe(1);
    expect(res1).toEqual({ ok: true, value: { returnTo: '/workbench?tab=pages', sessionExpiresAt: rootTokens.sessionExpiresAt } });
    expect(res2).toEqual(res1);
    expect(resBad).toEqual({ ok: false, code: 'INVALID_PASS' });

    // 3. Access token verifies via AuthServiceHttp JWKS/HTTP consumer without any Cloudflare RPC.
    const initialAccessA = IdentityReplies.value(await slotA.access());
    const consumerEnv = {
      IDENTITY_ISSUER: s.issuer,
      IDENTITY_AUDIENCE: s.audience,
      IDENTITY_INTERNAL_SECRET: s.internalSecret,
      IDENTITY_AUTHORITY: s.authFetcher,
    };
    const proof = await identityVerifierOf(consumerEnv).verify(initialAccessA);
    expect(proof.personId).toBe(s.owner.id);
    const caller = await identityConsumerOf(consumerEnv).caller(
      new Request(`${s.siteOrigin}/api/check`, { headers: { authorization: `Bearer ${initialAccessA}` } }),
      s.project.id,
    );
    expect(caller?.person.id).toBe(s.owner.id);
    expect(caller?.current.may).toContainEqual({ projectId: s.project.id, permission: '*', scopeId: '*' });

    // 4. Concurrent refresh token rotation coalesces via SQL CAS (zero blockConcurrencyWhile lock).
    s.raw.prepare('UPDATE browser_session SET access_expires = 0 WHERE slot_id = ?').run(slotIdA);
    const concurrentReads = Array.from({ length: 6 }, () => slotA.access());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(refreshCalls).toBe(1);

    releaseRefresh();
    const refreshedReplies = await Promise.all(concurrentReads);
    expect(refreshCalls).toBe(1);
    const refreshedTokens = refreshedReplies.map((reply) => IdentityReplies.value(reply));
    expect(new Set(refreshedTokens).size).toBe(1);
    expect(refreshedTokens[0]).not.toBe(initialAccessA);
    expect(s.raw.prepare('SELECT status, revision, claim_token, claim_expires_at FROM browser_session WHERE slot_id = ?').get(slotIdA)).toEqual({
      status: 'ready',
      revision: 2,
      claim_token: null,
      claim_expires_at: null,
    });

    // 5. Revoke slot A cleanly without affecting sibling slot B.
    expect(IdentityReplies.value(await slotA.revoke())).toBe(true);
    expect(await slotA.access()).toEqual({ ok: false, code: 'INVALID_PASS' });
    expect(IdentityReplies.value(await slotB.access())).toBe(siblingTokens.accessToken);
  });

  it('serves AuthServiceHttp public + internal browser routes backed by SqlBrowserSessionStore over plain HTTP fetch', async () => {
    const s = await buildPortableAuthStack();

    const jwksRes = await s.authServer.handle(new Request(`${s.issuer}/.well-known/jwks.json`));
    expect(jwksRes.status).toBe(200);
    expect((await jwksRes.json() as { keys: { kid: string }[] }).keys[0]?.kid).toBe('vps-zero-do-k1');

    const unauthInternal = await s.authServer.handle(new Request(`${s.issuer}${AUTH_INTERNAL_PREFIX}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: 'wrong' },
      body: JSON.stringify({ token: 'x' }),
    }));
    expect(unauthInternal.status).toBe(401);

    const prepared = IdentityReplies.value(await s.authClient.prepareBrowser({
      origin: s.siteOrigin,
      projectId: s.project.id,
      returnTo: '/workbench',
    }));
    expect(prepared.authorizationUrl).toContain(`${s.issuer}/authorize?request=`);
    expect(s.raw.prepare('SELECT COUNT(*) AS n FROM browser_login').get()).toEqual({ n: 1 });
    expect(IdentityReplies.value(await s.authClient.revokeBrowser(s.siteOrigin, prepared.cookie))).toBe(false);
  });

  it('enforces per-IP rate limiting in serveHost using injected clientIp (x-forwarded-for, no cf-connecting-ip) and in-process IRateLimiter', async () => {
    let now = 1_700_000_000_000;
    const limiter = new InProcessRateLimiter(2, 60_000, () => now);
    const runner = makeHostRunner({ executeAction: true });

    const config: IHostConfig = {
      projectId: 'proj-vps-public',
      providers: [],
      providerOrigin: '',
      publicOrigin: 'https://demo.vps.test',
      sessionSecret: null,
      authOrigin: null,
      people: new Map(),
      scopeIds: ['common'],
      editPages: ['/workbench'],
      loader: null,
      translator: null,
      platformDomain: null,
      publicActions: limiter,
      clientIp: extractForwardedClientIp,
    };

    const callAction = (headers: Record<string, string>) => serveHost(
      new Request('https://demo.vps.test/api/server-action/forms/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ message: 'hello' }),
      }),
      config,
      runner.gate,
      undefined,
    );

    // No cf-connecting-ip header at all — clientIp extracts the left-most x-forwarded-for entry.
    expect((await callAction({ 'x-forwarded-for': '203.0.113.10, 10.0.0.1' })).status).toBe(200);
    expect((await callAction({ 'x-forwarded-for': '203.0.113.10, 10.0.0.2', 'cf-connecting-ip': '198.51.100.99' })).status).toBe(200);

    // Third call from the same x-forwarded-for IP is throttled even if cf-connecting-ip changes.
    const throttled = await callAction({ 'x-forwarded-for': '203.0.113.10', 'cf-connecting-ip': '192.0.2.77' });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBe('60');
    expect(await throttled.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });

    // A different visitor IP on x-forwarded-for is admitted cleanly.
    expect((await callAction({ 'x-forwarded-for': '198.51.100.25' })).status).toBe(200);
    expect(limiter.seenKeys).toEqual([
      'demo.vps.test|forms|203.0.113.10',
      'demo.vps.test|forms|203.0.113.10',
      'demo.vps.test|forms|203.0.113.10',
      'demo.vps.test|forms|198.51.100.25',
    ]);

    // After sliding window elapses, 203.0.113.10 is allowed again without any DO alarm.
    now += 61_000;
    expect((await callAction({ 'x-forwarded-for': '203.0.113.10' })).status).toBe(200);
  });

  it('provisions isolated per-project node:sqlite IDatabaseRpc instances through IHostConfig.databaseGrant with ctx = undefined', async () => {
    const pool = new NodeProjectDatabasePool();
    pools.push(pool);
    const grants = new Map<string, TDatabaseGrant | undefined>();

    const baseConfig: Omit<IHostConfig, 'projectId' | 'publicOrigin'> = {
      providers: [],
      providerOrigin: '',
      sessionSecret: null,
      authOrigin: null,
      people: new Map(),
      scopeIds: ['common'],
      editPages: ['/workbench'],
      loader: null,
      translator: null,
      platformDomain: null,
      databaseGrant: (projectId) => pool.grantFor(projectId),
    };

    for (const projectId of ['proj-one', 'proj-two']) {
      const runner = makeHostRunner({
        onDatabaseGrant: (grant) => grants.set(projectId, grant),
      });
      const res = await serveHost(
        new Request(`https://${projectId}.vps.test/`),
        { ...baseConfig, projectId, publicOrigin: `https://${projectId}.vps.test` },
        runner.gate,
        undefined,
      );
      expect(res.status).toBe(200);
    }

    const grantOne = grants.get('proj-one');
    const grantTwo = grants.get('proj-two');
    expect(grantOne).toBeTypeOf('function');
    expect(grantTwo).toBeTypeOf('function');

    const dbOne = databaseOf(grantOne!());
    const dbTwo = databaseOf(grantTwo!());
    const schema = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)';
    await dbOne.exec(schema);
    await dbTwo.exec(schema);
    await dbOne.prepare('INSERT INTO notes (body) VALUES (?)').bind('only-in-one').run();
    await dbTwo.prepare('INSERT INTO notes (body) VALUES (?)').bind('only-in-two').run();

    expect((await dbOne.prepare('SELECT body FROM notes').all<{ body: string }>()).results).toEqual([{ body: 'only-in-one' }]);
    expect((await dbTwo.prepare('SELECT body FROM notes').all<{ body: string }>()).results).toEqual([{ body: 'only-in-two' }]);
  });

  it('runs a portable in-memory IBuildCoordinator honoring admission lease checks without Cloudflare Builder DO', async () => {
    let now = 1_700_000_000_000;
    const coordinator = new InMemoryBuildCoordinator(() => now);
    const payload = new TextEncoder().encode('tar-archive-bytes').buffer;

    const validAdmission: ICallerFetch = {
      fetch: (request) => {
        const url = new URL(request.url);
        expect(url.origin).toBe(CODE_IO_ORIGIN);
        expect(url.pathname).toBe('/build');
        expect(url.searchParams.get('side')).toBe('private');
        return Promise.resolve(Response.json({ checkedAtMs: now - 100, deadlineMs: now + 30_000 }));
      },
    };

    const okRes = await coordinator.run({ path: '/build', version: '2026.11.23', body: payload }, validAdmission);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('x-mosetta-builder')).toBe('2026.11.23');
    expect(await okRes.json()).toEqual({
      ok: true,
      builder: 'node-in-memory',
      path: '/build',
      version: '2026.11.23',
      bytes: payload.byteLength,
    });
    expect(coordinator.completed).toEqual([{ path: '/build', version: '2026.11.23', bytes: payload.byteLength }]);

    // Expired lease fails closed with 403.
    const expiredAdmission: ICallerFetch = {
      fetch: () => Promise.resolve(Response.json({ checkedAtMs: now - 5_000, deadlineMs: now - 1 })),
    };
    const expiredRes = await coordinator.run({ path: '/build-sources', version: '2026.11.23', body: payload }, expiredAdmission);
    expect(expiredRes.status).toBe(403);

    // Refused admission propagates refusal without executing a build.
    const deniedAdmission: ICallerFetch = {
      fetch: () => Promise.resolve(new Response('forbidden', { status: 403 })),
    };
    const deniedRes = await coordinator.run({ path: '/build', version: '2026.11.23', body: payload }, deniedAdmission);
    expect(deniedRes.status).toBe(403);
    expect(coordinator.completed).toHaveLength(1);
  });
});
