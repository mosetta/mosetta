import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lazyPaletteDatabaseGrant } from '@mosetta/host-platform/platform';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { PlatformBundleBuilder } from '../src/platform/platformBundles';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import { NativePlatformAuthorities } from '../src/platform/real/nativeAuthorities';
import { buildNativeBaseExports, buildNativeServiceCall, nativeDatabaseGrant } from '../src/platform/real/nativeCabinetAndServices';
import {
  createNativeHostContext,
  createNativeLoopbackFetch,
  handleNativeCapabilityRequest,
} from '../src/platform/real/nativeHostContext';
import { NativeWorkerLoader, getCapDescriptor, registerCapDescriptor } from '../src/platform/real/nativeLoader';
import { resolveNativeProviders } from '../src/platform/real/nativeProviders';
import {
  createIdentityConsumerEnv,
  createNativeDatabaseRpc,
  loadNativeRealConfig,
  nativeClientIp,
  nativeIdentityDiscoveryFor,
  normalizeHostname,
} from '../src/platform/real/nativeTypes';
import type { INativeMultiDbBinding, INativeRealEnv } from '../src/platform/real/nativeTypes';
import { handleRealApiRequest } from '../src/platform/real/realApiWorker';
import { handleRealAuthRequest } from '../src/platform/real/realAuthWorker';
import { handleRealPlatformRequest } from '../src/platform/real/realPlatformWorker';
import { createNativeInvokeFetcher, createNativeSqlDatabase } from '../src/platform/sqlAdapter';
import type { INativeDatabaseBinding, INativeStoreBinding } from '../src/platform/sqlAdapter';

function makeSqliteDbBinding(db: DatabaseSync): INativeDatabaseBinding {
  return {
    query(sql, params = []) {
      const trimmed = sql.trim().toUpperCase();
      const stmt = db.prepare(sql);
      const args = params as Array<string | number | null | Uint8Array>;
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.includes('RETURNING')) {
        const rawRows = stmt.all(...args) as Array<Record<string, unknown>>;
        const columns = rawRows.length > 0 ? Object.keys(rawRows[0]) : [];
        const rows = rawRows.map((r) => columns.map((c) => r[c]));
        return Promise.resolve({ columns, rows, changes: 0, lastRowId: 0 });
      }
      const res = stmt.run(...args);
      return Promise.resolve({ columns: [], rows: [], changes: Number(res.changes ?? 0), lastRowId: Number(res.lastInsertRowid ?? 0) });
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await this.query(s.sql, s.params ?? []));
      }
      return out;
    },
    migrate(migrations) {
      const applied: string[] = [];
      for (const m of migrations) {
        db.exec(m.sql);
        applied.push(m.name);
      }
      return Promise.resolve(applied);
    },
  };
}

function makeInMemoryMultiDb(): { readonly binding: INativeMultiDbBinding; readonly dbs: Map<string, DatabaseSync> } {
  const dbs = new Map<string, DatabaseSync>();
  const getDb = (ns: string): DatabaseSync => {
    let existing = dbs.get(ns);
    if (!existing) {
      existing = new DatabaseSync(':memory:');
      if (ns === 'registry') {
        for (const m of REGISTRY_MIGRATIONS) existing.exec(m.sql);
        const now = new Date().toISOString();
        existing.prepare(
          `INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, ready)
           VALUES (?, ?, 'active', 'shared', ?, ?, 1)`,
        ).run('proj-platform', 'platform', 'projects/proj-platform/', now);
        existing.prepare(
          `INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, ready)
           VALUES (?, ?, 'active', 'shared', ?, ?, 1)`,
        ).run('proj-docs', 'docs', 'projects/proj-docs/', now);
      }
      dbs.set(ns, existing);
    }
    return existing;
  };
  const root = makeSqliteDbBinding(getDb('registry'));
  return {
    dbs,
    binding: {
      ...root,
      open(namespace: string): INativeDatabaseBinding {
        return makeSqliteDbBinding(getDb(namespace));
      },
    },
  };
}

function makeMemoryStore(): {
  readonly store: INativeStoreBinding;
  readonly objects: Map<string, { body: Uint8Array; contentType: string; etag: string }>;
} {
  const objects = new Map<string, { body: Uint8Array; contentType: string; etag: string }>();
  const store: INativeStoreBinding = {
    get(key, bucket = 'code') {
      const hit = objects.get(`${bucket}/${key}`);
      if (!hit) return Promise.resolve({ found: false });
      return Promise.resolve({
        found: true,
        bodyBase64: Buffer.from(hit.body).toString('base64'),
        contentType: hit.contentType,
        etag: hit.etag,
        size: hit.body.byteLength,
      });
    },
    put(key, body, opts) {
      const bucket = opts?.bucket ?? 'code';
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      const etag = `"${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12)}"`;
      objects.set(`${bucket}/${key}`, {
        body: bytes,
        contentType: opts?.contentType ?? 'application/octet-stream',
        etag,
      });
      return Promise.resolve({ ok: true, size: bytes.byteLength, etag });
    },
    head(key, bucket = 'code') {
      const hit = objects.get(`${bucket}/${key}`);
      if (!hit) return Promise.resolve({ found: false });
      return Promise.resolve({ found: true, contentType: hit.contentType, etag: hit.etag, size: hit.body.byteLength });
    },
    delete(key, bucket = 'code') {
      return Promise.resolve({ deleted: objects.delete(`${bucket}/${key}`) });
    },
    list(prefix = '', bucket = 'code', limit = 1000) {
      const pfx = `${bucket}/${prefix}`;
      const items = [];
      for (const [full, val] of objects.entries()) {
        if (full.startsWith(pfx) && items.length < limit) {
          items.push({
            key: full.slice(bucket.length + 1),
            size: val.body.byteLength,
            contentType: val.contentType,
            etag: val.etag,
          });
        }
      }
      return Promise.resolve({ items, isTruncated: false });
    },
  };
  return { store, objects };
}

async function createMockRealEnv(extraSecrets: Record<string, string> = {}): Promise<INativeRealEnv> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const secretsMap: Record<string, string> = {
    PUBLIC_SCHEME: 'https',
    PLATFORM_DOMAIN: 'mosetta.link',
    PROJECTS_DOMAIN: 'mosetta.link',
    IDENTITY_ISSUER: 'https://auth.mosetta.link',
    IDENTITY_AUDIENCE: 'mosetta',
    IDENTITY_SIGNING_KEYS: JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'ES256', use: 'sig' }] }),
    IDENTITY_ACTIVE_KID: 'k1',
    IDENTITY_INTERNAL_SECRET: 'internal-secret-32-bytes-minimum-test',
    SECRETS_KEY: crypto.randomBytes(32).toString('base64'),
    PREVIEW_SIGNING_KEY: 'preview-signing-key-test-value',
    OIDC_ISSUER: 'https://idp.mosetta.link',
    OIDC_CLIENT_ID: 'client-1',
    OIDC_CLIENT_SECRET: 'secret-1',
    CABINET_PROJECT: 'proj-platform',
    EDIT_PAGES: '/workbench',
    BUILDER_URL: 'http://builder.internal:8080',
    MOSETTA_BUILDER_TOKEN: 'builder-secret',
    S3_ACCESS_KEY_ID: 'ak-test',
    S3_SECRET_ACCESS_KEY: 'sk-test',
    ...extraSecrets,
  };
  const { binding: db } = makeInMemoryMultiDb();
  const { store } = makeMemoryStore();
  return {
    DATABASE: db,
    STORE: store,
    SECRETS: {
      get(name) {
        return Promise.resolve(secretsMap[name] ?? null);
      },
    },
    INVOKE: {
      fetch(input, init) {
        const req = input instanceof Request && init === undefined ? input : new Request(input, init);
        const target = req.headers.get('x-mosetta-target-worker') ?? 'sys:platform';
        return Promise.resolve(Response.json({ invoked: target, url: req.url }));
      },
    },
    LOADER: {
      supportsContextPolicy: true,
      eval(opts, input) {
        if (opts.modules === null) return Promise.resolve({ cacheMiss: true });
        return Promise.resolve(Response.json({
          workerName: opts.workerName,
          entry: opts.entry,
          moduleCount: Object.keys(opts.modules).length,
          projectId: opts.projectId,
          dbNamespace: opts.dbNamespace,
          url: input instanceof Request ? input.url : String(input),
        }));
      },
    },
  };
}

describe('Real production platform bundle helpers and workers (in-process unit coverage)', () => {
  it('keeps retired projects pending and leaves objects untouched without native code and DB purge ports', async () => {
    const registry = new DatabaseSync(':memory:');
    try {
      // Restore an existing retirement before installing the registry's write guards.
      const [baseline, ...rest] = REGISTRY_MIGRATIONS;
      const seed = `INSERT INTO users (id, via, login, created_at) VALUES ('owner','test','owner','2025-01-01');
        INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at,namespace,ready)
          VALUES ('p-42','old-site','deleting','shared','projects/p-42/','2025-01-01','old-site',1);
        INSERT INTO project_retirements VALUES
          ('p-42','receipt','nonce','owner','key','{}','{}','digest','{}','old-site','old-site',1);`;
      registry.exec(baseline.sql.replace('CREATE TRIGGER', seed + '\nCREATE TRIGGER'));
      for (const migration of rest) registry.exec(migration.sql);
      const binding = makeSqliteDbBinding(registry);
      const env = await createMockRealEnv();
      const { store, objects } = makeMemoryStore();
      const nativeEnv = {
        ...env,
        DATABASE: { ...binding, open: (name: string) => name === 'registry' ? binding : env.DATABASE.open(name) },
        STORE: store,
      };
      await store.put('projects/p-42/manifest.json', '{}', { bucket: 'projects' });
      await store.put('projects/p-42/image.png', 'test', { bucket: 'cdn' });
      await store.put('projects/old-site/index.json', '{}', { bucket: 'code' });
      const before = [...objects.keys()];
      const secret = await env.SECRETS.get('IDENTITY_INTERNAL_SECRET');
      const collect = async (apply: boolean) => {
        const response = await handleRealPlatformRequest(new Request('https://platform.mosetta.link/internal/platform/operator/gc', {
          method: 'POST',
          headers: { 'x-mosetta-internal-secret': secret! },
          body: JSON.stringify({ project: 'old-site', referenceProjects: [], nowMs: Date.now(), apply }),
        }), nativeEnv);
        expect(response.status).toBe(200);
        const result = await response.json() as { summary: { retirements: unknown } };
        return result.summary.retirements;
      };
      expect(await collect(false)).toMatchObject({ planned: 1, completed: 0, failed: [] });
      for (let i = 0; i < 2; i++) {
        expect(await collect(true)).toMatchObject({ planned: 1, completed: 0, failed: ['old-site'] });
        expect([...objects.keys()]).toEqual(before);
        expect(registry.prepare('SELECT status FROM projects WHERE id=?').get('p-42')).toEqual({ status: 'deleting' });
      }
    } finally {
      registry.close();
    }
  });

  it('protects the default editor on an unconfigured host and respects custom paths', async () => {
    const blank = await createMockRealEnv({ EDIT_PAGES: '   ' });
    expect((await loadNativeRealConfig(blank.SECRETS)).raw.EDIT_PAGES).toBe('/workbench');
    const custom = await createMockRealEnv({ EDIT_PAGES: '/private,/studio' });
    expect((await loadNativeRealConfig(custom.SECRETS)).raw.EDIT_PAGES).toBe('/private,/studio');
  });

  it('covers nativeTypes config loading, DB RPC, client IP, hostname normalization, and discovery', async () => {
    const env = await createMockRealEnv({ ALLOW_INSECURE_ENDPOINTS: '1', PUBLIC_SCHEME: 'http' });
    const cfg = await loadNativeRealConfig(env.SECRETS);
    expect(cfg.platformDomain).toBe('mosetta.link');
    expect(cfg.allowInsecure).toBe(true);
    expect(cfg.s3Credentials?.accessKeyId).toBe('ak-test');

    expect(normalizeHostname('https://Sub.Example.Test/', 'fallback')).toBe('sub.example.test');
    expect(normalizeHostname('http://bad host:::', 'fallback')).toBe('fallback');
    expect(normalizeHostname('Plain.Host/', 'fallback')).toBe('plain.host');
    expect(normalizeHostname(undefined, 'fallback')).toBe('fallback');

    expect(nativeClientIp(new Request('https://a.test', { headers: { 'x-real-ip': '1.2.3.4' } }))).toBe('1.2.3.4');
    expect(nativeClientIp(new Request('https://a.test', { headers: { 'x-forwarded-for': '5.6.7.8, 9.9.9.9' } }))).toBe('5.6.7.8');
    expect(nativeClientIp(new Request('https://a.test'))).toBe('127.0.0.1');

    const nonDisc = nativeIdentityDiscoveryFor(new Request('https://a.test/'), 'https://auth.mosetta.link', false);
    expect(nonDisc).toBeNull();
    const okDisc = nativeIdentityDiscoveryFor(
      new Request('https://a.test/.well-known/oauth-protected-resource'),
      'https://auth.mosetta.link',
      false,
    );
    expect(okDisc?.status).toBe(200);
    const badDisc = nativeIdentityDiscoveryFor(
      new Request('https://a.test/.well-known/oauth-protected-resource'),
      'not-a-url',
      false,
    );
    expect(badDisc?.status).toBe(500);

    const rpc = createNativeDatabaseRpc(env.DATABASE.open('app_test1'));
    const applied = await rpc.migrate([{ name: 'm1', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)' }]);
    expect(applied).toEqual(['m1']);
    const batchRes = await rpc.batch([
      { sql: 'INSERT INTO t (id, v) VALUES (?, ?)', params: [1, 'hello'] },
      { sql: 'SELECT id, v FROM t', params: [] },
    ]);
    expect(batchRes[0].changes).toBe(1);
    expect(batchRes[1].rows).toEqual([[1, 'hello']]);
  });

  it('rejects isolation on legacy native loaders even on warm hits', async () => {
    const evaluate = vi.fn(() => Promise.resolve(new Response('ok')));
    const loader = new NativeWorkerLoader({ eval: evaluate });
    const stub = loader.get('prj:a:legacy', () => ({ mainModule: 'index.js', modules: { 'index.js': 'export default {}' } }));
    const invoke = (contextPolicy: string) => stub.getEntrypoint(undefined, { props: { contextPolicy } }).fetch(new Request('https://a.test'));
    await expect(invoke('isolated')).rejects.toThrow('does not support isolated');
    await expect(invoke('reusable')).resolves.toBeInstanceOf(Response);
    await expect(invoke('isolated')).rejects.toThrow('does not support isolated');
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('bounds static environments across context revisions and preserves hot workers', async () => {
    const fetched: string[] = [];
    const loader = new NativeWorkerLoader({
      supportsContextPolicy: true,
      eval(opts) {
        if (opts.modules) fetched.push(opts.workerName);
        return Promise.resolve(new Response('ok'));
      },
    });
    const run = (name: string) => loader.get(name, () => ({
      mainModule: 'a.js', modules: { 'a.js': 'export default {}' }, env: { name },
    })).getEntrypoint().fetch(new Request('https://site.invalid/'));
    for (let i = 0; i < 512; i++) await run('rev-' + i);
    await run('rev-0');
    await run('rev-512');
    await run('rev-0');
    await run('rev-1');
    expect(fetched).toHaveLength(514);
    expect(fetched.slice(-2)).toEqual(['rev-512', 'rev-1']);
  });

  it('passes per-call context policy independently of the code cache and strips it from guest props', async () => {
    const observed: Array<string | undefined> = [];
    const loader = new NativeWorkerLoader({
      supportsContextPolicy: true,
      eval(opts) {
        observed.push(opts.contextPolicy);
        expect(JSON.parse(opts.propsJson ?? '{}')).not.toHaveProperty('contextPolicy');
        return Promise.resolve(new Response('ok'));
      },
    });
    const factory = vi.fn(() => ({ mainModule: 'index.js', modules: { 'index.js': 'export default {}' } }));
    const stub = loader.get('same', factory);
    const run = (contextPolicy: string) => stub.getEntrypoint(undefined, { props: { contextPolicy } })
      .fetch(new Request('https://docs.mosetta.link'));
    await run('reusable');
    await run('isolated');
    await run('reusable');
    await expect(run('wrong')).rejects.toThrow('Unknown JS context policy');
    expect(observed).toEqual(['reusable', 'isolated', 'reusable']);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('reissues telemetry callbacks and the registered collector owner even without a database', async () => {
    const seen: Array<string | undefined> = [];
    const loader = new NativeWorkerLoader({
      async eval(opts) {
        seen.push(opts.ownerProjectId);
        if (opts.onTelemetry) {
          const props = JSON.parse(opts.propsJson ?? '{}') as { bindings: { TELEMETRY: unknown } };
          expect(props.bindings.TELEMETRY).toEqual({ __mosettaCap: 'telemetry', returnToLoader: true });
          await opts.onTelemetry([{ name: 'query' }]);
        }
        return new Response('ok');
      },
    });
    const stub = loader.get('one-worker', () => ({
      mainModule: 'index.js', modules: { 'index.js': 'export default {}' },
    }));
    const run = (bindings: Record<string, unknown>) => stub.getEntrypoint(undefined, { props: { bindings } })
      .fetch(new Request('https://test.invalid'));
    const outbound = (projectId: string) => registerCapDescriptor({}, {
      __mosettaCap: 'fetcher', service: 'CallerOutbound', target: 'sys:platform',
      props: { binding: { projectId, palette: '@mosetta/telemetry' } },
    });
    const a = vi.fn();
    const b = vi.fn();
    await run({ CALLER_OUTBOUND: outbound('one'), TELEMETRY: { emit: a } });
    await run({ CALLER_OUTBOUND: outbound('two'), TELEMETRY: { emit: b } });
    await run({});
    const db = await lazyPaletteDatabaseGrant({
      projectId: 'one', palette: '@mosetta/telemetry', readOnly: false, databaseGrant: () => () => ({}),
    });
    expect(db).toBeTypeOf('function');
    await run({ DATABASE: db?.(), CALLER_OUTBOUND: outbound('one') });
    await expect(run({ DATABASE: db?.(), CALLER_OUTBOUND: outbound('other') })).rejects.toMatchObject({
      code: 'CAPABILITY_FORBIDDEN',
    });
    expect(seen).toEqual(['one', 'two', undefined, 'one']);
    for (const emit of [a, b]) expect(emit).toHaveBeenCalledExactlyOnceWith([{ name: 'query' }]);
    await expect(run({ TELEMETRY: { __mosettaCap: 'telemetry', emit: a } })).rejects.toMatchObject({
      code: 'CAPABILITY_FORBIDDEN',
    });
    await expect(run({ CALLER_OUTBOUND: { __mosettaCap: 'fetcher', props: {} } })).rejects.toMatchObject({
      code: 'CAPABILITY_FORBIDDEN',
    });
  });

  it('keeps the selected managed and preview readers across a native loader round trip', async () => {
    const storeFetch = vi.fn();
    const resourceReadInvocation = vi.fn(async (req: Request, _props: unknown) => (
      req.url.endsWith('/list') ? Response.json([]) : Response.json(await req.json())
    ));
    const previewRead = vi.fn(() => Promise.resolve(new Response('preview')));
    const host = {
      storeFetch, resourceReadInvocation, previewRead, projectDatabase: vi.fn(),
      secrets: () => null, cabinetProjectId: () => undefined,
    };
    const entries = createNativeHostContext(host).exports as Record<string, (o: { props: unknown }) => unknown>;
    const props = { projectId: 'site', invocationId: 'request-one' };
    const managedRead = entries.ResourceReadInvocation({ props });
    const reader = entries.PreviewRead({ props: { claims: { projectId: 'site' } } });
    const grant = {
      provider: {
        name: 'content', store: 'content', intent: 'read',
        connector: { transport: 'web', url: 'https://content.invalid/site/' },
      },
      mode: 'read', view: 'action', managedRead, previewKey: 'draft.json',
      previewRead: { reader, isolationKey: 'draft' },
    };
    const wire = (input: unknown) => getCapDescriptor(entries.StoreCapability({ props: input }))?.grant;
    const cap = entries.StoreCapability({ props: grant });
    let encoded = '';
    const loader = new NativeWorkerLoader({
      eval(opts) {
        encoded = JSON.stringify(JSON.parse(opts.propsJson!).bindings.CONTENT.grant);
        return Promise.resolve(new Response('ok'));
      },
    });
    const stub = loader.get('site:read', () => ({ mainModule: 'index.js', modules: { 'index.js': 'export default {}' } }));
    await stub.getEntrypoint(undefined, { props: { bindings: { CONTENT: cap } } }).fetch(new Request('https://site.test'));
    const invoke = (method: string, key: string, value = encoded) => handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: { 'x-mosetta-cap-grant': value, 'x-mosetta-cap-key': key, 'x-mosetta-cap-method': method, 'x-mosetta-cap-etag': 'v1' },
      }), host,
    );
    const reply = await invoke('conditionalGet', '_workbench/pages.json');
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ key: '_workbench/pages.json', etag: 'v1' });
    expect(resourceReadInvocation).toHaveBeenCalledWith(expect.any(Request), props);
    expect(await (await invoke('get', 'draft.json')).text()).toBe('preview');
    expect(await (await invoke('list', '_workbench/')).json()).toEqual([]);
    expect(previewRead).toHaveBeenCalledTimes(1);
    expect(() => wire({ ...grant, managedRead: reader })).toThrow();
    expect(() => wire({ ...grant, managedRead: { fetch: vi.fn() } })).toThrow();
    expect(wire({ ...grant, view: 'public' })).not.toHaveProperty('managedRead');
    expect(wire({ ...grant, published: true })).not.toHaveProperty('previewRead');
    const forged = JSON.parse(encoded);
    forged.managedRead = forged.previewRead.reader;
    expect((await invoke('get', 'private', JSON.stringify(forged))).status).toBe(403);
    const wrongTarget = JSON.parse(encoded);
    wrongTarget.managedRead.target = 'sys:auth';
    expect((await invoke('get', 'private', JSON.stringify(wrongTarget))).status).toBe(403);
    expect(previewRead).toHaveBeenCalledTimes(1);
    expect(storeFetch).not.toHaveBeenCalled();
  });

  it('preserves the default network policy and explicit denial on cold and warm calls', async () => {
    const calls: Array<[string, boolean, boolean | undefined]> = [];
    const loader = new NativeWorkerLoader({
      eval(opts) {
        calls.push([opts.workerName, opts.modules === null, opts.allowOutboundFetch]);
        return Promise.resolve(new Response('ok'));
      },
    });
    const code = { mainModule: 'index.js', modules: { 'index.js': 'export default {}' } };
    const normal = loader.get('site', () => code).getEntrypoint();
    const migration = loader.get('migration', () => ({ ...code, globalOutbound: null })).getEntrypoint();
    for (const entry of [normal, migration, migration, normal]) {
      await entry.fetch(new Request('https://site.test/'));
    }
    expect(calls).toEqual([
      ['site', false, true], ['migration', false, false],
      ['migration', true, false], ['site', true, true],
    ]);
  });

  it('covers NativeWorkerLoader warm hit, cold cacheMiss fallback, WASM encoding, and capability descriptors', async () => {
    const evalCalls: Array<{ modules: unknown; propsJson?: string | null; dbNamespace?: string | null }> = [];
    let warmHit = false;
    const loader = new NativeWorkerLoader({
      eval(opts) {
        evalCalls.push({ modules: opts.modules, propsJson: opts.propsJson, dbNamespace: opts.dbNamespace });
        if (opts.modules === null) {
          return Promise.resolve(warmHit ? new Response('warm-ok', { status: 200 }) : { cacheMiss: true });
        }
        return Promise.resolve(new Response('cold-ok', { status: 200 }));
      },
    });

    const dbStub = registerCapDescriptor({ query: vi.fn() }, { __mosettaCap: 'database', project: 'p1' });
    expect(getCapDescriptor(dbStub)?.__mosettaCap).toBe('database');
    expect(getCapDescriptor(null)).toBeNull();

    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d]).buffer;
    const stub = loader.get('prj:p1:site:abc', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': 'export default {}', 'mod.wasm': { wasm: wasmBytes } },
      env: { FOO: 'bar' },
      globalOutbound: {},
    }));

    const first = await stub.getEntrypoint(undefined, {
      props: { bindings: { DATABASE: dbStub, PLAIN: 'yes', SKIP_FN: () => null }, extra: 1 },
    }).fetch(new Request('https://docs.mosetta.link/', { method: 'POST', body: 'hi' }));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('cold-ok');
    expect(evalCalls[0].dbNamespace).toBe('app_p1');

    // Second call with warmHit = true takes fast path (modules: null)
    warmHit = true;
    const second = await stub.getEntrypoint(undefined, { props: { bindings: {} } }).fetch(new Request('https://docs.mosetta.link/'));
    expect(await second.text()).toBe('warm-ok');

    // Third call with warmHit = false triggers cacheMiss -> repopulates via factory
    warmHit = false;
    const third = await stub.getEntrypoint(undefined, { props: { bindings: {} } }).fetch(
      new Request('https://docs.mosetta.link/submit', { method: 'POST', body: 'payload' }),
    );
    expect(await third.text()).toBe('cold-ok');
  });

  it('covers nativeProviders defaults, template parsing, and invalid JSON fallback', async () => {
    const env = await createMockRealEnv({ ROOT_PROJECT_TEMPLATE: '{invalid', NEWCOMER_PROJECT_LIMIT: '5' });
    const cfg = await loadNativeRealConfig(env.SECRETS);
    const providers = resolveNativeProviders(cfg);
    expect(providers.templateData.newcomerLimit).toBe(5);
    expect(providers.platformProvidersRaw).toContain('platform-public');
    expect(providers.apiProvidersRaw).toContain('api-public');
    expect(providers.publishTargetsRaw).toContain('palettes');

    const envValid = await createMockRealEnv({
      ROOT_PROJECT_TEMPLATE: JSON.stringify({
        templateSubdomain: 'tpl',
        templateEntities: [],
        configurationId: 'v2',
        storageBucket: null,
        newcomerLimit: 3,
      }),
    });
    const pValid = resolveNativeProviders(await loadNativeRealConfig(envValid.SECRETS));
    expect(pValid.templateData.templateSubdomain).toBe('tpl');
  });

  it('covers nativeHostContext loopback fetch, capability exports, and stateless /__mosetta_rt_cap__/* endpoints', async () => {
    const env = await createMockRealEnv();
    const cfg = await loadNativeRealConfig(env.SECRETS);
    await env.STORE.put('projects/docs/index.json', '{"version":1}', { bucket: 'code', contentType: 'application/json' });
    await env.STORE.put('projects/p1/logo.png', new Uint8Array([1, 2, 3]), { bucket: 'cdn', contentType: 'image/png' });

    const loopback = createNativeLoopbackFetch(cfg, env.STORE, env.INVOKE);
    const codeGet = await loopback('https://code.mosetta.link/projects/docs/index.json');
    expect(codeGet.status).toBe(200);
    const etag = codeGet.headers.get('etag')!;
    const code304 = await loopback('https://code.mosetta.link/projects/docs/index.json', { headers: { 'if-none-match': etag } });
    expect(code304.status).toBe(304);
    const codeHead = await loopback('https://code.mosetta.link/projects/docs/index.json', { method: 'HEAD' });
    expect(codeHead.status).toBe(200);
    const codeHead304 = await loopback('https://code.mosetta.link/projects/docs/index.json', { method: 'HEAD', headers: { 'if-none-match': etag } });
    expect(codeHead304.status).toBe(304);
    const code404 = await loopback('https://code.mosetta.link/projects/docs/missing.json');
    expect(code404.status).toBe(404);
    const head404 = await loopback('https://code.mosetta.link/projects/docs/missing.json', { method: 'HEAD' });
    expect(head404.status).toBe(404);

    const cdnGet = await loopback('https://cdn.mosetta.link/projects/p1/logo.png');
    expect(cdnGet.status).toBe(200);
    const authInv = await loopback('https://auth.mosetta.link/.well-known/jwks.json');
    expect((await authInv.json() as { invoked: string }).invoked).toBe('sys:auth');
    const apiInv = await loopback('https://api.mosetta.link/v1/health');
    expect((await apiInv.json() as { invoked: string }).invoked).toBe('sys:api');
    const platInv = await loopback('https://docs.mosetta.link/');
    expect((await platInv.json() as { invoked: string }).invoked).toBe('sys:platform');

    const grant = {
      provider: {
        name: 'custom-data',
        store: 'custom',
        intent: 'read-write',
        connector: {
          transport: 's3',
          endpoint: 'https://s3.native.internal/',
          bucket: 'projects',
          prefix: 'projects/p1/',
          credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
        },
      },
      mode: 'read-write',
      view: 'action',
    };
    const hostOpts = {
      storeFetch: loopback,
      projectDatabase: (id: string) => createNativeDatabaseRpc(env.DATABASE.open(`app_${id}`)),
      secrets: () => null,
      cabinetProjectId: () => 'proj-platform',
      callerOutbound: (req: Request) => Promise.resolve(Response.json({ outbound: req.url })),
    };
    const ctx = createNativeHostContext({ ...hostOpts, codeIo: () => Promise.resolve(new Response()) });
    const bindCode = ctx.exports!.CodeIo as (input: { props: unknown }) => object;
    expect(getCapDescriptor(bindCode({ props: {} }))).toMatchObject({ target: 'sys:api', service: 'CodeIo' });
    expect(nativeDatabaseGrant('p1', ctx)).toBeTypeOf('function');
    const secCap = (ctx.exports!.SecretsCapability as (o: { props: unknown }) => { get(n: string): Promise<string | null> })({
      props: { project: 'p1', namespace: '@x/y', module: 'm' },
    });
    await expect(secCap.get('API_KEY')).rejects.toThrow(/No secrets configured/);

    const putCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: {
          'x-mosetta-cap-method': 'put',
          'x-mosetta-cap-key': 'hello.txt',
          'x-mosetta-cap-grant': JSON.stringify(grant),
          'x-mosetta-cap-meta': JSON.stringify({ contentType: 'text/plain' }),
        },
        body: 'world',
      }),
      hostOpts,
    );
    expect(putCap.status).toBe(200);

    const getCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: { 'x-mosetta-cap-method': 'get', 'x-mosetta-cap-key': 'hello.txt', 'x-mosetta-cap-grant': JSON.stringify(grant) },
      }),
      hostOpts,
    );
    expect(getCap.status, `getCap status=${getCap.status}`).toBe(200);
    expect(await getCap.text()).toBe('world');

    const condCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: {
          'x-mosetta-cap-method': 'conditionalGet',
          'x-mosetta-cap-key': 'hello.txt',
          'x-mosetta-cap-etag': '"none"',
          'x-mosetta-cap-grant': JSON.stringify(grant),
        },
      }),
      hostOpts,
    );
    expect(condCap.status).toBe(200);

    const listCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: { 'x-mosetta-cap-method': 'list', 'x-mosetta-cap-key': '', 'x-mosetta-cap-grant': JSON.stringify(grant) },
      }),
      hostOpts,
    );
    expect(listCap.status).toBe(200);

    const delCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/store', {
        method: 'POST',
        headers: { 'x-mosetta-cap-method': 'delete', 'x-mosetta-cap-key': 'hello.txt', 'x-mosetta-cap-grant': JSON.stringify(grant) },
      }),
      hostOpts,
    );
    expect(delCap.status).toBe(204);

    const telCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/telemetry', { method: 'POST', body: '{}' }),
      hostOpts,
    );
    expect(telCap.status).toBe(200);

    const fetchCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/fetcher', {
        method: 'POST',
        headers: {
          'x-mosetta-cap-kind': 'CallerOutbound',
          'x-mosetta-cap-props': JSON.stringify({}),
          'x-mosetta-cap-orig-url': 'https://docs.mosetta.link/a',
        },
        body: 'x',
      }),
      hostOpts,
    );
    expect((await fetchCap.json() as { outbound: string }).outbound).toBe('https://docs.mosetta.link/a');

    const badCap = await handleNativeCapabilityRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/unknown', { method: 'POST' }),
      hostOpts,
    );
    expect(badCap.status).toBe(404);
  });

  it('accepts only the private CodeIo fetcher route and checks the inner protocol', async () => {
    const env = await createMockRealEnv();
    const invoke = (origin: string, kind: string) => handleRealApiRequest(new Request(origin + '/__mosetta_rt_cap__/fetcher', {
      headers: { 'x-mosetta-cap-kind': kind, 'x-mosetta-cap-props': '{}', 'x-mosetta-cap-orig-url': 'https://wrong.test/get' },
    }), env);
    expect((await invoke('https://api.mosetta.link', 'CodeIo')).status).toBe(403);
    expect((await invoke('https://cap.internal', 'CallerOutbound')).status).toBe(403);
    const denied = await invoke('https://cap.internal', 'CodeIo');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('covers NativePlatformAuthorities, realAuthWorker, realApiWorker, and realPlatformWorker request paths', async () => {
    const env = await createMockRealEnv();
    const cfg = await loadNativeRealConfig(env.SECRETS);
    const providers = resolveNativeProviders(cfg);
    const registryDb = createNativeSqlDatabase(env.DATABASE.open('registry'));
    const loopbackFetch = createNativeLoopbackFetch(cfg, env.STORE, env.INVOKE);
    const identityConsumerEnv = createIdentityConsumerEnv(cfg, createNativeInvokeFetcher(env.INVOKE, 'sys:auth'));
    const openInternalDb = (id: string) => createNativeDatabaseRpc(env.DATABASE.open(`internal_${id}`));

    const permissions = new ProjectPermissionCatalogues(loopbackFetch);
    const authorities = new NativePlatformAuthorities({
      permissions,
      config: cfg,
      providers,
      registryDb,
      openInternalDatabase: openInternalDb,
      cabinetProjectId: () => 'proj-platform',
      loader: new NativeWorkerLoader(env.LOADER!),
      apiFetcher: createNativeInvokeFetcher(env.INVOKE, 'sys:api'),
      identityConsumerEnv,
      fetchImpl: loopbackFetch,
    });
    expect((await authorities.rateLimiter.limit({ key: 'k1' })).success).toBe(true);
    expect(authorities.platformConfigOf()).toBeTruthy();
    expect(authorities.controlAuthority()).toBeTruthy();
    expect(authorities.resourceReadConfigOf().permissions).toBe(permissions);
    expect(authorities.platformConfigOf({ freshRegistry: true }).permissionCatalogues).toBe(permissions);
    expect(authorities.previewConfigOf()).toBeTruthy();
    expect(authorities.previewReadConfigOf()).toBeTruthy();
    expect(authorities.platformInternalHttp()).toBeTruthy();
    expect(authorities.projectAuthorizationSource()).toBeTruthy();
    expect(typeof (await authorities.mediaAvailable('proj-docs'))).toBe('boolean');

    const baseExports = buildNativeBaseExports({
      loopbackFetch,
      openAppDb: (id) => createNativeDatabaseRpc(env.DATABASE.open(`app_${id}`)),
      authorities,
      cabinetProjectId: () => 'proj-platform',
      identityConsumerEnv,
    });
    expect(baseExports.secrets()).toBeTruthy();
    expect(buildNativeServiceCall).toBeTypeOf('function');

    // Real auth worker JWKS + discovery
    const jwksRes = await handleRealAuthRequest(new Request('https://auth.mosetta.link/.well-known/jwks.json'), env);
    expect(jwksRes.status).toBe(200);
    const oauthMetaRes = await handleRealAuthRequest(new Request('https://auth.mosetta.link/.well-known/oauth-authorization-server'), env);
    expect(oauthMetaRes.status).toBe(200);

    // Real API worker OAuth protected resource discovery
    const apiRes = await handleRealApiRequest(new Request('https://api.mosetta.link/.well-known/oauth-protected-resource'), env);
    expect(apiRes.status).toBe(200);

    // Real platform worker discovery, /workbench 302, /__mosetta_rt_cap__/telemetry, and cabinet discovery
    const platDisc = await handleRealPlatformRequest(
      new Request('https://docs.mosetta.link/.well-known/oauth-protected-resource'),
      env,
    );
    expect(platDisc.status).toBe(200);
    const wbRes = await handleRealPlatformRequest(
      new Request('https://docs.mosetta.link/workbench', { headers: { accept: 'text/html' } }),
      env,
    );
    expect(wbRes.status).toBe(302);
    const capTel = await handleRealPlatformRequest(
      new Request('https://cap.internal/__mosetta_rt_cap__/telemetry', { method: 'POST', body: '{}' }),
      env,
    );
    expect(capTel.status).toBe(200);
    const cabDisc = await handleRealPlatformRequest(
      new Request('https://platform.mosetta.link/.well-known/oauth-protected-resource'),
      env,
    );
    expect(cabDisc.status).toBe(200);

    // Production bundle emitter (`bundles-manifest.json` + `manifest.json` + `{platform,api,auth}.mjs`)
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-prod-bundles-unit-'));
    try {
      const built = await PlatformBundleBuilder.buildProductionBundles(outDir);
      expect(built.files).toEqual([
        'bundles-manifest.json',
        'manifest.json',
        'platform.mjs',
        'api.mjs',
        'auth.mjs',
      ]);
      expect(fs.existsSync(path.join(outDir, 'bundles-manifest.json'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
      expect(built.manifest.files['platform.mjs']?.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
