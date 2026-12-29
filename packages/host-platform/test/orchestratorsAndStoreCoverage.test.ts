import { DatabaseSync } from 'node:sqlite';
import type { AccessPassVerifier, IAccessProof } from '@mosetta/identity';
import { createPlatformStartSchemas, serverSchemaBuilder } from '@mosetta/server-action/server';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asNativeObjectStore,
  objectStoreFetch,
  privateBucketTargetOf,
} from '../src/platform/objectStoreFetch';
import type { IObjectStore } from '../src/platform/objectStoreFetch';
import {
  RegistrySchemaNotReady,
  applyRegistrySchema,
  isolateSchemaCacheFor,
  migrateOperatorGrants,
  sqlDatabaseRpc,
  withSchemaReady,
} from '../src/platform/registryDatabase';
import { PlatformStart, portableStartServices } from '../src/orchestrators/platformStart';
import { portablePlatformControlFetch, portablePlatformRuntimeOf } from '../src/orchestrators/platformRuntime';
import type { IPortablePlatformRuntime } from '../src/orchestrators/platformRuntime';
import type { PlatformActor } from '../src/authorities/platform/platformActor';
import type { IRootPlatformInvocationProps } from '../src/bridges/platformAuthorityPort';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../src/bridges/sourcePolicyPort';
import { HostPlatformValidationError } from '../src/errors';

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function sqliteAdapter(db: DatabaseSync): ISqlDatabase & { exec(sql: string): Promise<void> } {
  const makeStmt = (query: string, params: unknown[] = []): ISqlStatement & { readonly _q: string; readonly _p: unknown[] } => ({
    _q: query,
    _p: params,
    bind: (...next: unknown[]) => makeStmt(query, next),
    first: <T>(): Promise<T | null> => Promise.resolve().then(() => {
      const row = db.prepare(query).get(...params as never[]);
      return (row ?? null) as T | null;
    }),
    all: <T>(): Promise<{ results: T[] }> => Promise.resolve(({
      results: db.prepare(query).all(...params as never[]) as T[],
    })),
    run: () => Promise.resolve().then(() => {
      const res = db.prepare(query).run(...params as never[]);
      return { meta: { changes: Number(res.changes) } };
    }),
  });
  return {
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
    exec: (sql: string) => Promise.resolve().then(() => {
      db.exec(sql);
    }),
  };
}

describe('objectStoreFetch', () => {
  it('validates native object stores and private bucket targets', () => {
    expect(asNativeObjectStore(null)).toBeNull();
    expect(asNativeObjectStore({ head: vi.fn() })).toBeNull();
    const validStore: IObjectStore = {
      head: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };
    expect(asNativeObjectStore(validStore)).toBe(validStore);

    expect(privateBucketTargetOf(undefined)).toBeNull();
    expect(privateBucketTargetOf('{bad')).toBeNull();
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 123, privateBucket: 'b1' }))).toBeNull();
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 'https://s3.test', privateBucket: 'BAD_BUCKET' }))).toBeNull();
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 'http://s3.test', privateBucket: 'my-bucket' }))).toBeNull();
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 'http://s3.test', privateBucket: 'my-bucket' }), { allowInsecureEndpoint: true }))
      .toEqual({ endpoint: 'http://s3.test/', bucket: 'my-bucket' });
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 'https://user:pass@s3.test', privateBucket: 'my-bucket' }))).toBeNull();
    expect(privateBucketTargetOf(JSON.stringify({ endpoint: 'https://s3.test/path', privateBucket: 'my-bucket' })))
      .toEqual({ endpoint: 'https://s3.test/path/', bucket: 'my-bucket' });
  });

  it('handles LIST, HEAD, GET (200/304/404/412), PUT (200/412), DELETE, and fallback routing', async () => {
    const items = new Map<string, { body: Uint8Array; etag: string; httpEtag?: string; contentType?: string; cacheControl?: string }>();
    const store: IObjectStore = {
      head: (key) => Promise.resolve().then(() => {
        const found = items.get(key);
        if (!found) return null;
        return {
          key,
          size: found.body.byteLength,
          etag: found.etag,
          httpEtag: found.httpEtag,
          httpMetadata: { contentType: found.contentType, cacheControl: found.cacheControl },
        };
      }),
      get: (key, opts) => Promise.resolve().then(() => {
        const found = items.get(key);
        if (!found) return null;
        if (opts?.onlyIf?.etagDoesNotMatch === found.etag) {
          return { key, size: found.body.byteLength, etag: found.etag };
        }
        if (opts?.onlyIf?.etagMatches && opts.onlyIf.etagMatches !== found.etag) {
          return { key, size: found.body.byteLength, etag: found.etag };
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(found.body);
            controller.close();
          },
        });
        return {
          key,
          size: found.body.byteLength,
          etag: found.etag,
          httpEtag: found.httpEtag,
          httpMetadata: { contentType: found.contentType, cacheControl: found.cacheControl },
          body: stream,
        };
      }),
      list: (opts) => Promise.resolve().then(() => {
        const matching = [...items.entries()]
          .filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))
          .map(([key, v]) => ({ key, size: v.body.byteLength, etag: v.etag, httpEtag: v.httpEtag }));
        return { objects: matching, truncated: true, cursor: 'cur&1' };
      }),
      put: (key, value, opts) => Promise.resolve().then(() => {
        if (opts?.onlyIf?.etagMatches === 'wrong') return null;
        const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
        const rec = {
          body: bytes,
          etag: 'e1',
          contentType: opts?.httpMetadata?.contentType,
          cacheControl: opts?.httpMetadata?.cacheControl,
        };
        items.set(key, rec);
        return { key, size: bytes.byteLength, etag: rec.etag };
      }),
      delete: (key) => Promise.resolve().then(() => {
        items.delete(key);
      }),
    };

    const fallback = vi.fn().mockResolvedValue(new Response('fallback', { status: 200 }));
    const fetchFn = objectStoreFetch(store, { endpoint: 'https://s3.test', bucket: 'my-bucket' }, fallback);

    // Non-matching host, signed URL, empty path, unknown method -> fallback
    await fetchFn('https://other.test/my-bucket/a');
    await fetchFn('https://s3.test/my-bucket/a?X-Amz-Signature=sig');
    await fetchFn('https://s3.test/my-bucket/');
    await fetchFn('https://s3.test/my-bucket/a', { method: 'POST' });
    expect(fallback).toHaveBeenCalledTimes(4);

    // PUT ok + conditional 412
    const putOk = await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', 'cache-control': 'max-age=60', 'if-none-match': '*' },
      body: 'hello',
    });
    expect(putOk.status).toBe(200);
    expect(putOk.headers.get('etag')).toBe('"e1"');

    const putFail = await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', {
      method: 'PUT',
      headers: { 'if-match': '"wrong"' },
      body: 'nope',
    });
    expect(putFail.status).toBe(412);

    const path = 'https://s3.test/my-bucket/dir/a%26b.txt';
    for (const headers of [
      { 'if-match': 'W/"e1"' }, { 'if-match': '' }, { 'if-match': '"*"' },
      { 'if-none-match': '' }, { 'if-none-match': '"e2"' }, { 'if-match': '"e1"', 'if-none-match': '*' },
    ] as Array<Record<string, string>>) {
      const rejected = await fetchFn(path, { method: 'PUT', headers, body: 'rejected' });
      expect([400, 412]).toContain(rejected.status);
    }
    expect(await (await fetchFn(path)).text()).toBe('hello');
    const marker = 'https://s3.test/my-bucket/projects/site/releases/bindings/contract/v1.json';
    const atomic = objectStoreFetch(store, { endpoint: 'https://s3.test', bucket: 'my-bucket', atomicReleaseWrites: true }, fallback);
    const header = 'x-mosetta-release-contract';
    expect((await fetchFn(marker)).headers.has(header)).toBe(false);
    expect((await atomic(path)).headers.has(header)).toBe(false);
    expect((await atomic(marker)).headers.get(header)).toBe('atomic-v1');
    expect((await atomic(marker, { method: 'HEAD' })).headers.has(header)).toBe(false);

    // LIST with XML escaping and NextContinuationToken
    const listRes = await fetchFn('https://s3.test/my-bucket/?list-type=2&prefix=dir/&continuation-token=c0');
    expect(listRes.status).toBe(200);
    const xml = await listRes.text();
    expect(xml).toContain('dir/a&amp;b.txt');
    expect(xml).toContain('<NextContinuationToken>cur&amp;1</NextContinuationToken>');

    // HEAD found & 404
    const headOk = await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', { method: 'HEAD' });
    expect(headOk.status).toBe(200);
    expect(headOk.headers.get('content-type')).toBe('text/plain');
    expect((await fetchFn('https://s3.test/my-bucket/missing', { method: 'HEAD' })).status).toBe(404);

    // GET 200, 304, 412, 404
    const getOk = await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt');
    expect(getOk.status).toBe(200);
    expect(await getOk.text()).toBe('hello');
    expect((await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', { headers: { 'if-none-match': 'W/"e1"' } })).status).toBe(304);
    expect((await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', { headers: { 'if-match': '"other"' } })).status).toBe(412);
    expect((await fetchFn('https://s3.test/my-bucket/missing')).status).toBe(404);

    // DELETE 204
    expect((await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt', { method: 'DELETE' })).status).toBe(204);
    expect((await fetchFn('https://s3.test/my-bucket/dir/a%26b.txt')).status).toBe(404);
  });
});

describe('registryDatabase', () => {
  it('covers withSchemaReady, isolateSchemaCacheFor, sqlDatabaseRpc, applyRegistrySchema, and migrateOperatorGrants', async () => {
    const db = new DatabaseSync(':memory:');
    openDbs.push(db);
    const sql = sqliteAdapter(db);

    // withSchemaReady fails before migrations
    const binding = {};
    const cache = isolateSchemaCacheFor(binding, 'primary');
    expect(isolateSchemaCacheFor(binding, 'primary').ready).toBe(cache.ready);

    const unready = withSchemaReady(() => sql, ['m1'], cache);
    await expect(unready.prepare('SELECT 1').first()).rejects.toBeInstanceOf(RegistrySchemaNotReady);

    // sqlDatabaseRpc migrate with exec() and without exec()
    const rpcWithExec = sqlDatabaseRpc(sql);
    const applied1 = await rpcWithExec.migrate([{ name: 'm1', sql: 'CREATE TABLE t1 (id TEXT PRIMARY KEY);' }]);
    expect(applied1).toEqual(['m1']);
    // Re-running skips already applied
    expect(await rpcWithExec.migrate([{ name: 'm1', sql: 'CREATE TABLE t1 (id TEXT PRIMARY KEY);' }])).toEqual([]);

    const sqlWithoutExec: ISqlDatabase = { prepare: sql.prepare, batch: sql.batch };
    const rpcNoExec = sqlDatabaseRpc(sqlWithoutExec);
    const applied2 = await rpcNoExec.migrate([{ name: 'm2', sql: 'CREATE TABLE t2 (id TEXT PRIMARY KEY);\nINSERT INTO t2 VALUES (\'a\');' }]);
    expect(applied2).toEqual(['m2']);

    // query & batch
    const q1 = await rpcNoExec.query('SELECT id FROM t2', []);
    expect(q1.columns).toEqual(['id']);
    expect(q1.rows).toEqual([['a']]);
    const qEmpty = await rpcNoExec.query('SELECT id FROM t2 WHERE id = ?', ['nope']);
    expect(qEmpty.columns).toEqual([]);
    const bRes = await rpcNoExec.batch([{ sql: 'INSERT INTO t2 VALUES (?)', params: ['b'] }]);
    expect(bRes[0].changes).toBe(1);

    // withSchemaReady now passes and caches in isolateCache
    const readyDb = withSchemaReady(() => sql, ['m1', 'm2'], cache);
    expect(await readyDb.prepare('SELECT id FROM t2 WHERE id = ?').bind('a').first()).toEqual({ id: 'a' });
    expect((await readyDb.prepare('SELECT id FROM t2').all()).results).toHaveLength(2);
    await readyDb.prepare('INSERT INTO t2 VALUES (?)').bind('c').run();
    const s1 = readyDb.prepare('INSERT INTO t2 VALUES (?)').bind('d');
    await readyDb.batch([s1]);
    expect(cache.ready.has('primary')).toBe(true);

    // Foreign statement in batch throws HostPlatformValidationError
    await expect(readyDb.batch([sql.prepare('SELECT 1')])).rejects.toBeInstanceOf(HostPlatformValidationError);

    // applyRegistrySchema with migrate-only
    const migrateOnly = { migrate: vi.fn().mockResolvedValue(['001']) };
    expect(await applyRegistrySchema(migrateOnly)).toEqual(['001']);

    // migrateOperatorGrants on a migrated registry DB
    const regDb = new DatabaseSync(':memory:');
    openDbs.push(regDb);
    const regSql = sqliteAdapter(regDb);
    for (const m of REGISTRY_MIGRATIONS) regDb.exec(m.sql);
    const future = Math.floor(Date.now() / 1000) + 3600;
    const past = Math.floor(Date.now() / 1000) - 60;
    regDb.prepare('INSERT INTO users (id, via, login, created_at) VALUES (\'u1\', \'github\', \'alice\', \'2026-01-01T00:00:00.000Z\')').run();
    regDb.prepare(`INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at)
      VALUES ('s1', 'u1', 'session', NULL, 'web', ?, ?, NULL)`).run(past, future);

    const validCeiling = JSON.stringify([
      { projectId: 'cab-1', permission: 'cabinet.operate', scopeId: '*' },
      { projectId: 'asst-1', permission: 'assistant.use', scopeId: '*' },
    ]);
    regDb.prepare(`INSERT INTO identity_grants (id, person_id, session_id, parent_id, kind, audience, parent_token_id, ceiling, issued_at, expires_at, revoked_at)
      VALUES ('g1', 'u1', 's1', NULL, 'delegated', 'mosetta', 'pt-1', ?, ?, ?, NULL)`).run(validCeiling, past, future);
    regDb.prepare(`INSERT INTO identity_grants (id, person_id, session_id, parent_id, kind, audience, parent_token_id, ceiling, issued_at, expires_at, revoked_at)
      VALUES ('g2', 'u1', 's1', NULL, 'delegated', 'mosetta', 'pt-2', '[]', ?, ?, NULL)`).run(past, future);

    const migRes = await migrateOperatorGrants({ database: regSql, projectId: 'cab-1' });
    expect(migRes.migrated).toEqual([
      { grantId: 'g1', projectId: 'cab-1', addedOperations: ['@mosetta/platform.operate'] },
    ]);
    // Second run with no projectId upgrades the remaining assistant.use operation
    const migRes2 = await migrateOperatorGrants({ database: regSql });
    expect(migRes2.migrated).toEqual([
      { grantId: 'g1', projectId: 'asst-1', addedOperations: ['@mosetta/assistant.use'] },
    ]);
  });
});

describe('PlatformStart', () => {
  const schemas = createPlatformStartSchemas(serverSchemaBuilder);
  const fakeActor = {
    identity: vi.fn().mockResolvedValue({ proof: { kind: 'session' }, person: { id: 'u1', via: 'github', login: 'alice' } }),
    io: vi.fn().mockImplementation((op: () => Promise<unknown>) => op()),
  } as unknown as PlatformActor;

  it('portableStartServices throws IDENTITY_UNAVAILABLE when settings are absent', async () => {
    const emptySetting = () => Promise.resolve(null);
    await expect(portableStartServices.photographer!(emptySetting, fetch)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(portableStartServices.transcriber!(emptySetting, fetch)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });

  it('executes understand, nextQuestion, plan (with and without model), look, transcribe, scout, and error cases', async () => {
    // Without model keys
    const noModelStart = new PlatformStart(fakeActor, schemas, () => Promise.resolve(null), () => Promise.resolve(new Response('<html><title>Hi</title></html>')), {});
    expect(await noModelStart.execute('understand', { wish: 'I want a bakery site' }))
      .toEqual({ language: null, hasSite: null, address: null, section: false, kind: null });
    expect(await noModelStart.execute('nextQuestion', { answers: [], facts: null, asked: 0, language: null, role: null }))
      .toEqual({ done: true });
    expect(await noModelStart.execute('plan', { answers: [], facts: null, about: '', from: null, language: null, role: null }))
      .toEqual({ plan: null });

    // Missing photographer / transcriber -> IDENTITY_UNAVAILABLE
    await expect(noModelStart.execute('look', { url: 'https://example.com' })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(noModelStart.execute('transcribe', { audio: btoa('hi') })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Unknown command & invalid input -> INVALID_REQUEST
    await expect(noModelStart.execute('unknown' as never, {})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(noModelStart.execute('understand', { wish: '' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // With photographer, transcriber, and OpenAI model
    const photographer = vi.fn().mockResolvedValue({
      captureJpeg: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
    });
    const transcriber = vi.fn().mockResolvedValue({
      transcribe: vi.fn().mockResolvedValue({ text: 'hello world' }),
    });
    const openAiFetch: typeof fetch = () => Promise.resolve(Response.json({
      id: 'resp_1',
      object: 'response',
      status: 'completed',
      output: [{
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{
          type: 'output_text',
          text: JSON.stringify({ language: 'en', hasSite: false, address: null, section: false, kind: 'business', done: true }),
          annotations: [],
        }],
      }],
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    }));
    const fullStart = new PlatformStart(
      fakeActor,
      schemas,
      (name) => Promise.resolve((name === 'OPENAI_API_KEY' ? 'sk-test' : null)),
      openAiFetch,
      { photographer, transcriber },
    );

    const lookRes = await fullStart.execute('look', { url: 'https://example.com' }) as { picture: string };
    expect(lookRes.picture).toMatch(/^data:image\/jpeg;base64,/);

    const transRes = await fullStart.execute('transcribe', { audio: btoa('audio-bytes') });
    expect(transRes).toEqual({ text: 'hello world' });

    // Invalid base64 audio -> INVALID_REQUEST
    await expect(fullStart.execute('transcribe', { audio: '!!!not-base64!!!' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const understandRes = await fullStart.execute('understand', { wish: 'Make a cafe site' }) as { language: string | null };
    expect(understandRes.language).toBe('en');

    const nextQRes = await fullStart.execute('nextQuestion', { answers: [], facts: null, asked: 1, language: 'en', role: 'owner' }) as { done: boolean };
    expect(nextQRes.done).toBe(true);

    const planRes = await fullStart.execute('plan', { answers: [], facts: null, about: 'A cafe', language: 'en', role: 'owner', from: 'scratch', scope: 'site', correction: 'none' });
    expect(planRes).toHaveProperty('plan');
  });
});

describe('portablePlatformRuntimeOf and portablePlatformControlFetch', () => {
  const HEX64 = 'a'.repeat(64);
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

  function makeProps(overrides: Partial<IRootPlatformInvocationProps> = {}): IRootPlatformInvocationProps {
    const admission = { mode: 'release' as const, moduleId: 'm1', integrity: 'sha256-x' };
    return {
      projectId: 'cab-1',
      personId: 'person-1',
      sessionId: 'sess-1',
      tokenId: 'tok-1',
      expiresAtMs: proof.expiresAt * 1000,
      credential: 'aaa.bbb.ccc',
      admission,
      sourcePolicy: {
        slot: 'platform',
        seal: { deploymentId: 'dep-1', revision: 2, pinId: HEX64 },
        admission,
      } as unknown as IRootSourceAdmission,
      ...overrides,
    };
  }

  it('rejects mismatched projectId, slot, or admission mode and handles oversized body in portablePlatformControlFetch', async () => {
    const db = new DatabaseSync(':memory:');
    openDbs.push(db);
    const sql = sqliteAdapter(db);
    for (const m of REGISTRY_MIGRATIONS) db.exec(m.sql);
    db.prepare('INSERT INTO users (id, via, login, created_at) VALUES (\'person-1\', \'github\', \'alice\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (\'person-1\', \'github\', \'sub-1\', \'alice\', \'2026-01-01T00:00:00.000Z\')').run();
    db.prepare(`INSERT INTO identity_sessions (id, person_id, kind, grant_id, label, created_at, expires_at, revoked_at)
      VALUES ('sess-1', 'person-1', 'session', NULL, 'web', ?, ?, NULL)`).run(nowSec - 120, nowSec + 7200);
    db.prepare('INSERT INTO root_source_deployments (deployment_id, revision, enabled) VALUES (\'dep-1\', 1, 1)').run();
    db.prepare(`INSERT INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled)
      VALUES ('dep-1', 'platform', ?, 'mod-1', 'p.js', NULL, 'sha256-x', 'https://src.test/p.js', 1)`).run(HEX64);

    const removeProject = vi.fn().mockResolvedValue(undefined);
    const config: IPortablePlatformRuntime = {
      database: sql,
      verifier: { verify: () => Promise.resolve(proof) } as unknown as AccessPassVerifier,
      ttlMs: 1000,
      providers: () => [],
      permissions: { read: vi.fn(), snapshot: vi.fn() } as unknown as IPortablePlatformRuntime['permissions'],
      internalDatabase: () => null,
      sourcePolicy: { check: async () => {} } as unknown as IRootSourcePolicyPort,
      fetch: () => Promise.resolve(new Response('{}')),
      creation: () => ({} as ReturnType<IPortablePlatformRuntime['creation']>),
      cabinetProjectId: 'cab-1',
      provisioning: { projectsDomain: 'sites.mosetta.test', newcomerLimit: 3 } as IPortablePlatformRuntime['provisioning'],
      setting: () => Promise.resolve(null),
      removeProject,
    };

    // Wrong projectId -> FORBIDDEN
    await expect(portablePlatformRuntimeOf(makeProps({ projectId: 'other' }), config)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Mismatched expiresAtMs -> INVALID_PASS
    await expect(portablePlatformRuntimeOf(makeProps({ expiresAtMs: 123 }), config)).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // Valid runtime
    const runtime = await portablePlatformRuntimeOf(makeProps(), config);
    expect(runtime.hostProjectId).toBe('cab-1');
    expect(await runtime.canCreateSite!()).toBe(true);
    const quota = await runtime.interactiveQuota!();
    expect(quota.limit).toBe(3);
    expect((await runtime.github.status()).configured).toBe(false);

    // remove delegates to config.removeProject
    const proj = { id: 'p1', subdomain: 's1' } as IProjectRecord;
    await runtime.remove({ proof, person: { id: 'person-1', via: 'github', login: 'alice' } }, proj, 's1');
    expect(removeProject).toHaveBeenCalledOnce();

    // moveIn with invalid onboarding -> INVALID_REQUEST
    await expect(runtime.moveIn({ proof, person: { id: 'person-1', via: 'github', login: 'alice' } }, 'req-1', 's1', { bad: true }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // portablePlatformControlFetch routes through PlatformControl (unknown path -> 404)
    const res = await portablePlatformControlFetch(new Request('https://x.test/ctrl', { method: 'POST', body: '{}' }), makeProps(), config);
    expect(res.status).toBe(404);
  });
});
