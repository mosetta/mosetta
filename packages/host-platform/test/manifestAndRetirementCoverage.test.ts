import { DatabaseSync } from 'node:sqlite';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof } from '@mosetta/identity';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { REGISTRY_MIGRATIONS, SqlProjectRetirements } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rebuildProjectManifests } from '../src/authorities/content/manifestRebuild';
import { requestScopedPermissions, rootContentController } from '../src/authorities/content/contentRuntime';
import type { IRootContentRuntime } from '../src/authorities/content/contentRuntime';
import {
  RootProjectRetirement,
  newRootRetirement,
  rootProjectRetirement,
} from '../src/authorities/platform/projectRetirement';
import type { IRootProjectRetirementRuntime } from '../src/authorities/platform/projectRetirement';
import { PlatformControlFailure } from '../src/authorities/platform/platformControl';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../src/bridges/sourcePolicyPort';

const HEX64_A = 'a'.repeat(64);
const HEX64_C = 'c'.repeat(64);

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function createMigratedSqlDb(): { db: DatabaseSync; sql: ISqlDatabase } {
  const db = new DatabaseSync(':memory:');
  openDbs.push(db);
  for (const m of REGISTRY_MIGRATIONS) {
    db.exec(m.sql);
  }
  const makeStmt = (query: string, params: unknown[] = []): ISqlStatement & { readonly _q: string; readonly _p: unknown[] } => ({
    _q: query,
    _p: params,
    bind: (...next: unknown[]) => makeStmt(query, next),
    first: <T>(): Promise<T | null> => Promise.resolve().then(() => {
      const row = db.prepare(query).get(...params as never[]);
      return (row ?? null) as T | null;
    }),
    all: <T>(): Promise<{ results: T[] }> => Promise.resolve().then(() => {
      const rows = db.prepare(query).all(...params as never[]) as T[];
      return { results: rows };
    }),
    run: () => Promise.resolve().then(() => {
      const res = db.prepare(query).run(...params as never[]);
      return { meta: { changes: Number(res.changes) } };
    }),
  });
  const sql: ISqlDatabase = {
    prepare: (query: string) => makeStmt(query),
    batch: (stmts: readonly ISqlStatement[]) => Promise.resolve().then(() => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          const inner = s as ISqlStatement & { readonly _q: string; readonly _p: unknown[] };
          const res = db.prepare(inner._q).run(...inner._p as never[]);
          out.push({ results: [], meta: { changes: Number(res.changes) } });
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }),
  };
  return { db, sql };
}

function createMemoryStore(initial: Record<string, string | object> = {}): {
  files: Map<string, string>;
  store: IStoreCapability;
} {
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(initial)) {
    files.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const store: IStoreCapability = {
    get: (key: string) => Promise.resolve().then(() => {
      const val = files.get(key);
      if (val === undefined) return new Response('Not Found', { status: 404 });
      return new Response(val, { status: 200, headers: { 'content-type': 'application/json' } });
    }),
    put: async (key: string, body: BodyInit | null) => {
      let text = '';
      if (typeof body === 'string') text = body;
      else if (body instanceof Uint8Array) text = new TextDecoder().decode(body);
      else if (body instanceof ArrayBuffer) text = new TextDecoder().decode(new Uint8Array(body));
      else if (body) text = await new Response(body).text();
      files.set(key, text);
      return new Response(null, { status: 200, headers: { etag: `"etag-${key}"` } });
    },
    delete: (key: string) => Promise.resolve().then(() => {
      files.delete(key);
      return new Response(null, { status: 204 });
    }),
    head: (key: string) => Promise.resolve(new Response(null, { status: files.has(key) ? 200 : 404 })),
    list: (prefix = '') => Promise.resolve([...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: files.get(key)!.length }))),
  };
  return { files, store };
}

function insertProject(db: DatabaseSync, overrides: {
  id: string;
  subdomain: string;
  status?: string;
  mode?: string;
  ready?: number;
  namespace?: string;
}): void {
  db.prepare(`INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, disabled_distributions, ready)
    VALUES (?, ?, ?, ?, 'bucket-a', ?, '2026-01-01T00:00:00.000Z', NULL, ?, '[]', ?)`)
    .run(
      overrides.id,
      overrides.subdomain,
      overrides.status ?? 'active',
      overrides.mode ?? 'shared',
      `sites/${overrides.subdomain}`,
      overrides.namespace ?? `ns-${overrides.id}`,
      overrides.ready ?? 1,
    );
}

describe('rebuildProjectManifests', () => {
  it('rebuilds pages, prefabs, drafts, versions, config, icon, and gone entries, and skips already-built or missing-store projects', async () => {
    const { db, sql } = createMigratedSqlDb();

    // Project 1: full legacy site with existing ownership for one page, malformed entries, icon, gone
    insertProject(db, { id: 'p1', subdomain: 'alpha', namespace: 'ns-alpha' });
    db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (?, ?, ?, ?, \'2026-01-01T00:00:00.000Z\')').run('p1', 'common', 'Common', 'common');
    db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (?, ?, ?, ?, \'2026-01-01T00:00:00.000Z\')').run('p1', 'blog', 'Blog', 'blog');
    db.prepare(`INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
      VALUES ('p1', 'existing-home', 'pages', 'pages/home', 'inc-home', 'common', 2, 'live')`).run();

    // Project 2: already has manifest head -> skipped
    insertProject(db, { id: 'p2', subdomain: 'beta' });
    db.prepare(`INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms)
      VALUES ('p2', 1, '1-gen', '{}', 1, 1000)`).run();

    // Project 3: openStore returns null -> skipped
    insertProject(db, { id: 'p3', subdomain: 'gamma' });

    const { store: store1, files: files1 } = createMemoryStore({
      'config.json': { title: 'Alpha Site' },
      'icon.json': { tag: 'v1', type: 'image/png' },
      'gone/%2Fold-page.json': {},
      'pages/home/page.json': {
        scopeId: 'common',
        accessVersion: 2,
        live: 2,
        locked: true,
        type: 'page',
        endpoint: 'handler',
        names: { en: 'Home' },
        versions: { 1: 'archived', 2: 'published', bad: 'published', 3: 'unknown', 4: 'published' },
      },
      'pages/home/versions/1.json': { pattern: '/', title: 'Home v1', root: { type: 'box' } },
      'pages/home/versions/2.json': { pattern: '/', title: 'Home v2', root: { type: 'box' } },
      'pages/home/versions/4.json': '{not-valid-json',
      'pages/home/drafts/draft-01.json': { seq: 3, baseRev: 2, title: 'Draft 1', pattern: '/draft', createdAt: '2026-01-02T00:00:00.000Z' },
      'pages/home/drafts/draft-02.json': '{broken-json',
      'pages/bad/page.json': '[1,2,3]',
      'prefabs/card/prefab.json': {
        scopeId: 'unknown-scope',
        live: 1,
        type: 'unit',
        endpoint: 'action',
        versions: { 1: 'published' },
      },
      'prefabs/card/versions/1.json': { title: 'Card', root: { type: 'box' } },
      'prefabs/card/drafts/draft-03.json': { title: 'Card Draft' },
    });

    const result = await rebuildProjectManifests({
      database: sql,
      openStore: (project) => (project.id === 'p1' ? store1 : null),
    });

    expect(result.rebuilt).toHaveLength(1);
    expect(result.rebuilt[0]).toMatchObject({
      id: 'p1',
      subdomain: 'alpha',
      pages: 1,
      prefabs: 1,
      drafts: 2,
      revision: 1,
    });
    expect(result.skipped).toEqual(['beta', 'gamma']);
    expect(files1.has('manifest.json')).toBe(true);

    // Verify projectId filter and fallback scope when 'common' is absent + non-object config
    insertProject(db, { id: 'p4', subdomain: 'delta', namespace: 'ns-delta' });
    db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (?, ?, ?, ?, \'2026-01-01T00:00:00.000Z\')').run('p4', 'custom', 'Custom', 'custom');
    const { store: store4 } = createMemoryStore({
      'config.json': 'not-an-object',
      'pages/about/page.json': { versions: {} },
    });
    const single = await rebuildProjectManifests({
      database: sql,
      projectId: 'p4',
      openStore: () => store4,
    });
    expect(single.rebuilt).toHaveLength(1);
    expect(single.rebuilt[0]).toMatchObject({ id: 'p4', subdomain: 'delta', pages: 1, prefabs: 0, drafts: 0 });
  });
});

describe('requestScopedPermissions and rootContentController reuse', () => {
  it('caches permission snapshots within the request window and delegates read()', async () => {
    const read = vi.fn().mockResolvedValue({ entries: [], checkedAtMs: Date.now(), expiresAtMs: null });
    const snapshot = vi.fn().mockImplementation(() => Promise.resolve(({
      entries: [{ name: 'content.edit', target: 'resource' as const }],
      checkedAtMs: Date.now(),
      expiresAtMs: Date.now() + 10_000,
    })));
    const scoped = requestScopedPermissions({ read, snapshot });
    const providers: readonly IStoreConnector[] = [
      { store: 'public-code', baseUrl: 'https://cdn.test', token: '' } as unknown as IStoreConnector,
    ];

    await scoped.read(providers, ['dist-a']);
    expect(read).toHaveBeenCalledOnce();

    const first = await scoped.snapshot(providers, ['dist-a', 'dist-a'], true);
    const second = await scoped.snapshot(providers, ['dist-a'], true);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(second.entries).toEqual(first.entries);

    // Different disabled set misses cache
    await scoped.snapshot(providers, ['dist-b'], false);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('serves publishedPrefabs via rootContentController including list-only and full-doc fetch with 404/error handling', async () => {
    const { db, sql } = createMigratedSqlDb();
    insertProject(db, { id: 'proj-c1', subdomain: 'content-site', namespace: 'ns-c1', ready: 1 });
    db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (\'proj-c1\', \'common\', \'Common\', \'common\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare(`INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
      VALUES ('proj-c1', 'pf-1', 'prefabs', 'prefabs/hero', 'inc-1', 'common', 1, 'live'),
             ('proj-c1', 'pf-2', 'prefabs', 'prefabs/missing', 'inc-2', 'common', 1, 'live'),
             ('proj-c1', 'pf-3', 'prefabs', 'prefabs/unpub', 'inc-3', 'common', 1, 'live')`).run();
    db.prepare(`INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, deleted)
      VALUES ('proj-c1', 'pf-1', 'prefabs', 'hero', 2, 3, 0, 0),
             ('proj-c1', 'pf-2', 'prefabs', 'missing', 1, 2, 0, 0),
             ('proj-c1', 'pf-3', 'prefabs', 'unpub', NULL, 1, 0, 0)`).run();
    db.prepare(`INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, created_at_ms)
      VALUES ('proj-c1', 'pf-1', 2, 'published', 'blobs/hero.json', 'sha-1', 1000),
             ('proj-c1', 'pf-2', 1, 'published', 'blobs/missing.json', 'sha-2', 1000)`).run();

    const proof: IAccessProof = {
      issuer: 'https://auth.test',
      audience: 'mosetta',
      kind: 'session',
      personId: 'u1',
      sessionId: 's1',
      tokenId: 't1',
      via: ['github'],
      issuedAt: Math.floor(Date.now() / 1000) - 60,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };

    let fetchMode: 'ok' | 'fail' = 'ok';
    const mockFetch: typeof fetch = (input) => Promise.resolve().then(() => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (fetchMode === 'fail') return new Response('boom', { status: 500 });
      if (url.endsWith('blobs/hero.json')) {
        return new Response(JSON.stringify({ title: 'Hero', root: { type: 'box' } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const sourcePolicy: IRootSourcePolicyPort = { check: vi.fn().mockResolvedValue(undefined) } as unknown as IRootSourcePolicyPort;
    const config = {
      database: sql,
      verifier: { verify: () => Promise.resolve(proof) } as unknown as AccessPassVerifier,
      ttlMs: 1000,
      providers: () => [{
        name: 'content',
        store: 'content',
        intent: 'read-write',
        connector: { transport: 'http', baseUrl: 'https://store.test/content', auth: { type: 'none' } },
      } as unknown as IStoreConnector],
      permissions: { read: vi.fn(), snapshot: vi.fn() } as unknown as IRootContentRuntime['permissions'],
      schemas: {} as IRootContentRuntime['schemas'],
      fetch: mockFetch,
      sourcePolicy,
    } as IRootContentRuntime;

    const admission: IRootSourceAdmission = {
      slot: 'content',
      seal: { deploymentId: 'dep-1', revision: 1, pinId: HEX64_C },
    } as IRootSourceAdmission;

    const ctrl = rootContentController('proj-c1', config, admission);
    const headers = { authorization: 'Bearer aaa.bbb.ccc' };

    // List published prefabs without names (no store fetch)
    const listRes = await ctrl.handle(new Request('https://x.test/content', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'publishedPrefabs', input: {} }),
    }));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { ok: boolean; namespace: string; prefabs: { name: string; rev: number }[] };
    expect(listBody.ok).toBe(true);
    expect(listBody.namespace).toBe('ns-c1');
    expect(listBody.prefabs).toEqual([{ name: 'hero', rev: 2 }, { name: 'missing', rev: 1 }]);

    // Fetch specific names (hero succeeds, missing returns 404 and is skipped)
    const fetchRes = await ctrl.handle(new Request('https://x.test/content', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'publishedPrefabs', input: { names: ['hero', 'missing', 'unpub'] } }),
    }));
    expect(fetchRes.status).toBe(200);
    const fetchBody = await fetchRes.json() as { prefabs: { name: string; doc?: { title: string } }[] };
    expect(fetchBody.prefabs).toHaveLength(1);
    expect(fetchBody.prefabs[0].name).toBe('hero');
    expect(fetchBody.prefabs[0].doc?.title).toBe('Hero');

    // Upstream 500 -> 503 IDENTITY_UNAVAILABLE
    fetchMode = 'fail';
    const failRes = await ctrl.handle(new Request('https://x.test/content', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'publishedPrefabs', input: { names: ['hero'] } }),
    }));
    expect(failRes.status).toBe(503);

    // Wrong slot in source admission -> 403 FORBIDDEN
    const badSlotCtrl = rootContentController('proj-c1', config, { ...admission, slot: 'platform' });
    const badSlotRes = await badSlotCtrl.handle(new Request('https://x.test/content', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'publishedPrefabs', input: {} }),
    }));
    expect(badSlotRes.status).toBe(403);
  });
});

describe('RootProjectRetirement', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const proof: IAccessProof = {
    issuer: 'https://auth.test',
    audience: 'mosetta',
    kind: 'session',
    personId: 'person-1',
    sessionId: 'sess-1',
    tokenId: 'tok-1',
    via: ['github'],
    issuedAt: nowSec - 60,
    expiresAt: nowSec + 3600,
  };
  const source: IRootSourceAdmission = {
    slot: 'platform',
    seal: { deploymentId: 'dep-1', revision: 2, pinId: HEX64_A },
  } as IRootSourceAdmission;

  function makeRetirementConfig(sql: ISqlDatabase, overrideProof: IAccessProof = proof): IRootProjectRetirementRuntime {
    return {
      database: sql,
      verifier: { verify: () => Promise.resolve(overrideProof) } as unknown as AccessPassVerifier,
      ttlMs: 1000,
      providers: () => [],
      permissions: { read: vi.fn(), snapshot: vi.fn() },
      sourcePolicy: { check: async () => {} } as unknown as IRootSourcePolicyPort,
      fetch: () => Promise.resolve(new Response('{}', { status: 200 })),
      cabinetProjectId: 'cab-1',
      templateSubdomain: 'template',
    };
  }

  function seedLiveSession(db: DatabaseSync): void {
    db.prepare('INSERT INTO users (id, via, login, created_at) VALUES (\'person-1\', \'github\', \'alice\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare('INSERT INTO users (id, via, login, created_at) VALUES (\'person-2\', \'github\', \'bob\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (\'person-1\', \'github\', \'sub-1\', \'alice\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (\'person-2\', \'github\', \'sub-2\', \'bob\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare(`INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at)
      VALUES ('sess-1', 'person-1', 'session', NULL, 'web', ?, ?, NULL)`).run(nowSec - 120, nowSec + 7200);
    db.prepare(`INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at)
      VALUES ('sess-2', 'person-2', 'session', NULL, 'web', ?, ?, NULL)`).run(nowSec - 120, nowSec + 7200);
    db.prepare('INSERT INTO root_source_deployments (deployment_id, revision, enabled) VALUES (\'dep-1\', 1, 1)').run();
    db.prepare(`INSERT INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
      VALUES ('dep-1', 'platform', ?, 'mod-1', 'p.js', NULL, 'sha256-x', 'https://src.test/p.js', 1)`).run(HEX64_A);
  }

  function busyServiceFixture(permission = 'site.remove', expiresAt = Date.now() - 60_000, release?: 'empty' | 'dispatched') {
    const { db, sql } = createMigratedSqlDb();
    seedLiveSession(db);
    insertProject(db, { id: 'tmpl-1', subdomain: 'template' });
    insertProject(db, { id: 'publisher', subdomain: 'publisher' });
    // A terminated worker never marks its claimed installation step uncertain.
    const startedAt = Date.now() - 100_000;
    for (const id of ['alpha', 'other']) {
      insertProject(db, { id, subdomain: id });
      db.prepare('UPDATE project_resource_catalogues SET source_key=? WHERE project_id=?').run(HEX64_C, id);
      db.prepare(`INSERT INTO project_io_operations
        (operation_id, nonce, capability_hash, project_id, target_name, permission, source_key, source_generation,
         provider_generation, payload_digest, credential_key, original_proof, credential_end_ms, state, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'active', ?)`)
        .run(id, id, HEX64_A, id, release ? 'palettes/example' : 'services', release ? 'code.release' : 'services.defaults',
          HEX64_C, HEX64_C, HEX64_C, HEX64_A, JSON.stringify(proof), expiresAt, startedAt - 1000);
      if (release === 'empty') continue;
      db.prepare(`INSERT INTO project_io_steps (operation_id, step_id, nonce, request_digest, state, started_at_ms)
        VALUES (?, 'install', ?, ?, 'claimed', ?)`).run(id, id, HEX64_C, startedAt);
      if (release) continue;
      db.prepare(`INSERT INTO service_technical_attempts
        (proof_digest, consumer_project_id, consumer_source_key, consumer_generation, consumer_origin,
         publisher_project_id, publisher_source_key, publisher_generation, publisher_origin, brand, version,
         grant_json, expires_at_ms, state, publisher_state)
        VALUES (?, ?, ?, 1, ?, 'publisher', ?, 1, 'https://publisher.test', 'assistant', '1.0.0', '[]', ?, 'active', 'claimed')`)
        .run(id, id, HEX64_C, `https://${id}.test`, HEX64_A, expiresAt);
    }
    db.prepare('INSERT INTO project_access_versions (project_id, revision) VALUES (?, 1)').run('alpha');
    db.prepare(`INSERT INTO project_roles (project_id, id, title, allowances, includes)
      VALUES ('alpha', 'member', 'Member', ?, '[]')`).run(JSON.stringify([{ permission, scopeId: '*' }]));
    db.prepare('INSERT INTO grants (project_id, user_id, role_id) VALUES (?, ?, ?)').run('alpha', 'person-1', 'member');
    const config: IRootProjectRetirementRuntime = {
      ...makeRetirementConfig(sql),
      providers: () => [{ name: 'platform', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }],
      fetch: () => Promise.resolve(Response.json({ version: 1, palettes: {} })),
    };
    return {
      db,
      retire: () => new RootProjectRetirement('pass-1', 'alpha', 'alpha', config, source).retire(),
      states: (id: string) => db.prepare(`SELECT io.state AS operation, t.state AS attempt
        FROM project_io_operations io LEFT JOIN service_technical_attempts t ON t.consumer_project_id=io.project_id
        WHERE io.project_id=?`).get(id),
    };
  }

  it('settles expired service work only for the authorized project and retires it immediately', async () => {
    const f = busyServiceFixture();
    await expect(f.retire()).resolves.toMatchObject({ projectId: 'alpha', repeated: false });
    expect(f.states('alpha')).toEqual({ operation: 'completed', attempt: 'completed' });
    expect(f.states('other')).toEqual({ operation: 'active', attempt: 'active' });
  });

  it('retires only expired releases without a step and only for the selected site', async () => {
    const f = busyServiceFixture('site.remove', undefined, 'empty');
    await expect(f.retire()).resolves.toMatchObject({ projectId: 'alpha' });
    expect(f.states('alpha')).toMatchObject({ operation: 'completed' });
    expect(f.states('other')).toMatchObject({ operation: 'active' });
  });

  it.each(['live', 'dispatched'])('keeps a %s release busy', async (state) => {
    const f = state === 'live'
      ? busyServiceFixture('site.remove', Date.now() + 60_000, 'empty')
      : busyServiceFixture('site.remove', undefined, 'dispatched');
    await expect(f.retire()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.states('alpha')).toMatchObject({ operation: 'active' });
  });

  it('keeps unexpired service attempts busy', async () => {
    const f = busyServiceFixture('site.remove', Date.now() + 60_000);
    await expect(f.retire()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.states('alpha')).toEqual({ operation: 'active', attempt: 'active' });
  });

  it('does not reconcile expired work for a member without site.remove', async () => {
    const f = busyServiceFixture('content.read');
    await expect(f.retire()).rejects.toMatchObject({ code: 'BUSY' });
    expect(f.states('alpha')).toEqual({ operation: 'active', attempt: 'active' });
  });

  it('rechecks removal permission after reconciliation', async () => {
    const f = busyServiceFixture();
    f.db.exec(`CREATE TRIGGER revoke_after_recovery AFTER UPDATE OF state ON project_io_operations
      WHEN NEW.state='completed' BEGIN DELETE FROM grants WHERE project_id=NEW.project_id; END;`);
    await expect(f.retire()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.states('alpha')).toEqual({ operation: 'completed', attempt: 'completed' });
  });

  it('validates constructor arguments and config', () => {
    const { sql } = createMigratedSqlDb();
    const cfg = makeRetirementConfig(sql);
    expect(() => new RootProjectRetirement('pass', '', 'sub', cfg, source)).toThrow(IdentityError);
    expect(() => new RootProjectRetirement('pass', 'p1', 'x'.repeat(65), cfg, source)).toThrow(IdentityError);
    expect(() => new RootProjectRetirement('pass', 'p1', 'sub', { ...cfg, cabinetProjectId: '' }, source)).toThrow(IdentityError);
    expect(() => new RootProjectRetirement('pass', 'p1', 'sub', { ...cfg, ttlMs: -1 }, source)).toThrow(IdentityError);
  });

  it('handles missing template, missing/inactive project, protected projects, confirmation mismatch, and historical replay', async () => {
    const { db, sql } = createMigratedSqlDb();
    seedLiveSession(db);
    const cfg = makeRetirementConfig(sql);

    // Missing template -> INVALID_CONFIG
    await expect(rootProjectRetirement('p1', 'pass-1', 'alpha', cfg, source)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    // Seed template and cabinet
    insertProject(db, { id: 'tmpl-1', subdomain: 'template' });
    insertProject(db, { id: 'cab-1', subdomain: 'platform' });
    insertProject(db, { id: 'p-ded', subdomain: 'ded', mode: 'dedicated' });
    insertProject(db, { id: 'p-inactive', subdomain: 'old', status: 'retired' });
    insertProject(db, { id: 'p-ok', subdomain: 'alpha', ready: 0 });

    // Missing / inactive project -> FORBIDDEN
    await expect(rootProjectRetirement('nonexistent', 'pass-1', 'alpha', cfg, source)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rootProjectRetirement('p-inactive', 'pass-1', 'old', cfg, source)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Protected projects (cabinet, template, dedicated mode) -> PROJECT_PROTECTED
    await expect(rootProjectRetirement('cab-1', 'pass-1', 'platform', cfg, source)).rejects.toBeInstanceOf(PlatformControlFailure);
    await expect(rootProjectRetirement('tmpl-1', 'pass-1', 'template', cfg, source)).rejects.toMatchObject({ code: 'PROJECT_PROTECTED' });
    await expect(rootProjectRetirement('p-ded', 'pass-1', 'ded', cfg, source)).rejects.toMatchObject({ code: 'PROJECT_PROTECTED' });

    // Confirmation mismatch -> CONFIRMATION_MISMATCH
    await expect(rootProjectRetirement('p-ok', 'pass-1', 'wrong-name', cfg, source)).rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });

    // Not a member -> pendingPreflight throws FORBIDDEN
    await expect(rootProjectRetirement('p-ok', 'pass-1', 'alpha', cfg, source)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Add membership -> hits ensureProjectIdle (ready === 0 -> BUSY)
    db.prepare('INSERT OR IGNORE INTO project_access_versions (project_id, revision) VALUES (\'p-ok\', 1)').run();
    db.prepare('INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (\'p-ok\', \'owner\', \'Owner\', \'[{"permission":"site.remove","scopeId":"*"}]\', \'[]\')').run();
    db.prepare('INSERT INTO grants (project_id, user_id, role_id) VALUES (\'p-ok\', \'person-1\', \'owner\')').run();
    await expect(rootProjectRetirement('p-ok', 'pass-1', 'alpha', cfg, source)).rejects.toMatchObject({ code: 'BUSY' });

    // Historical retirement record replay (stubbed via SqlProjectRetirements.read)
    const credKey = await ProjectCataloguePolicy.hash('pass-1');
    const readSpy = vi.spyOn(SqlProjectRetirements.prototype, 'read').mockResolvedValue({
      id: 'ret-1',
      projectId: 'p-hist',
      subdomain: 'hist-site',
      personId: 'person-1',
      credentialKey: credKey,
      originalProof: proof,
      retiredAtMs: 12345,
    });
    try {
      const receipt = await new RootProjectRetirement('pass-1', 'p-hist', '  HIST-SITE ', cfg, source).retire();
      expect(receipt).toEqual({
        id: 'ret-1',
        projectId: 'p-hist',
        subdomain: 'hist-site',
        retiredAtMs: 12345,
        repeated: true,
      });

      // Historical confirmation mismatch
      await expect(new RootProjectRetirement('pass-1', 'p-hist', 'wrong', cfg, source).retire())
        .rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });

      // Historical wrong person -> FORBIDDEN
      const otherCfg = makeRetirementConfig(sql, { ...proof, personId: 'person-2', sessionId: 'sess-2' });
      await expect(new RootProjectRetirement('pass-1', 'p-hist', 'hist-site', otherCfg, source).retire())
        .rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Historical delegated pass without grant row -> INVALID_PASS
      const delegatedCfg = makeRetirementConfig(sql, { ...proof, kind: 'delegated' });
      await expect(new RootProjectRetirement('different-pass', 'p-hist', 'hist-site', delegatedCfg, source).retire())
        .rejects.toMatchObject({ code: 'INVALID_PASS' });

      // newRootRetirement wrapper
      const fakeProj: IProjectRecord = {
        id: 'p-hist',
        subdomain: 'hist-site',
        status: 'active',
        mode: 'shared',
        storage: { bucket: null, prefix: 'sites/hist-site' },
        createdAt: '2026-01-01T00:00:00.000Z',
        publicOrigin: null,
        namespace: 'default',
        disabledDistributions: [],
        ready: true,
      };
      await expect(newRootRetirement('pass-1', fakeProj, 'hist-site', source, cfg)).resolves.toBeUndefined();
    } finally {
      readSpy.mockRestore();
    }

    // A busy project with an unavailable catalogue must stay busy.
    insertProject(db, { id: 'p-busy', subdomain: 'busy-site', ready: 1 });
    db.prepare('INSERT OR IGNORE INTO project_access_versions (project_id, revision) VALUES (\'p-busy\', 1)').run();
    db.prepare('INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (\'p-busy\', \'owner\', \'Owner\', \'[{"permission":"site.remove","scopeId":"*"}]\', \'[]\')').run();
    db.prepare('INSERT INTO grants (project_id, user_id, role_id) VALUES (\'p-busy\', \'person-1\', \'owner\')').run();
    const busySpy = vi.spyOn(SqlProjectRetirements.prototype, 'busy').mockResolvedValue(true);
    try {
      await expect(rootProjectRetirement('p-busy', 'pass-1', 'busy-site', cfg, source)).rejects.toMatchObject({ code: 'BUSY' });
    } finally {
      busySpy.mockRestore();
    }

    // Ready & idle project -> reaches authorizeRetirementCheck and fails cleanly when catalogue/source unavailable
    await expect(rootProjectRetirement('p-busy', 'pass-1', 'busy-site', cfg, source)).rejects.toBeInstanceOf(IdentityError);
  });
});
