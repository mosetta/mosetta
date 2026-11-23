import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { DevContentCommands, DevContentProject, DEV_CONTENT_PROFILE, handleDevContentBootstrap, devContentContext, devContentCallbackRequest, devContentExecution } from '../../workerd/src/devContentCommands';
import type { IDevContentPersistence, IDevContentEnv } from '../../workerd/src/devContentCommands';
import { createContentSchemas } from '../../content/src/content';
import { serverSchemaBuilder } from '../../server-action/src/server/server';
import worker from '../../workerd/src/devWorker';
import { signRequest } from '../../stores/src/sigv4';
import type { IContentMutationTarget, TContentMutationResult } from '../../content/src/mutations';
import type { IHostContext } from '../../server/src/storeCapability';

const REF = '_ns_local_t_component_n_Page_v_1_0_0';
const doc = (seq?: number) => ({ id: 'root', reference: REF, pattern: '/article', children: [], ...(seq === undefined ? {} : { seq }) });
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
});
class Disk {
  readonly data = new Map<string, string>();

  writes = 0;

  failAfterPut?: () => void;

  fetch = (input: string | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init); const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (request.method === 'PUT') return request.text().then((body) => {
      this.data.set(key, body); this.writes++; this.failAfterPut?.(); return new Response(null, { status: 204 });
    });
    if (request.method === 'DELETE') {
      this.data.delete(key); this.writes++; return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (!key || key.endsWith('/')) {
      const entries = new Map<string, string>();
      for (const name of this.data.keys()) if (name.startsWith(key)) {
        const rest = name.slice(key.length); const first = rest.split('/')[0]; entries.set(first, rest.includes('/') ? 'directory' : 'file');
      }
      return Promise.resolve(Response.json([...entries].map(([name, type]) => ({ name, type }))));
    }
    const body = this.data.get(key);
    return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: { 'content-length': String(body.length), 'last-modified': 'fixed' } }));
  };
}
function value<T extends object>(result: TContentMutationResult<T>): T {
  expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.code); return result;
}
function fixture() {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('CREATE TABLE state (id INTEGER PRIMARY KEY,json TEXT)');
  const pages = new Disk(); const prefabs = new Disk(); const app = new Disk(); app.data.set('config.json', '{}');
  let failFinal = false; let authorized = true;
  const persistence: IDevContentPersistence = { read: () => {
    const held = db.prepare('SELECT json FROM state WHERE id=1').get(); return held ? JSON.parse(String(held.json)) as ReturnType<IDevContentPersistence['read']> : null;
  },
  write: (state) => {
    db.prepare('INSERT INTO state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(state)); if (failFinal && state.active === null && state.operations.at(-1)?.state === 'completed') throw new Error('Lost local metadata reply');
  } };
  const schemas = createContentSchemas(serverSchemaBuilder);
  const env = { PAGES: pages, PREFABS: prefabs, APP: app };
  const catalogue = { descriptors: () => Promise.resolve([{ id: REF, reference: { namespace: 'local', type: 'component' as const, name: 'Page', version: '1.0.0' } }]) };
  const make = () => new DevContentCommands(persistence, 'local-root', env, schemas, catalogue, () => {
    if (!authorized) throw new Error('Local authority expired');
  });
  return { db, pages, prefabs, env, persistence, make, commands: make(), failFinal: () => {
    failFinal = true;
  }, deny: () => {
    authorized = false;
  } };
}

describe('local managed content profile', () => {
  it('performs all seven domain operations with stable IDs, CAS and conserved published bytes across rename', async () => {
    const f = fixture(); await f.commands.initialize();
    const created = value(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: doc() }));
    const forked = value(await f.commands.fork({ target: created.target, source: { document: doc() } }));
    expect(await f.commands.save({ target: created.target, draftId: created.draftId, document: doc(2) })).toEqual({ ok: true });
    expect(await f.commands.discard({ target: created.target, draftId: forked.draftId })).toEqual({ ok: true });
    expect(await f.commands.publish({ target: created.target, draftId: created.draftId })).toEqual({ ok: true, live: 1 });
    const bytes = f.pages.data.get('article/versions/1.json');
    const moved = value(await f.commands.move({ target: created.target, scopeId: 'common', name: 'renamed' }));
    expect(moved.target).toEqual({ ...created.target, accessVersion: 2 });
    expect(f.pages.data.get('renamed/versions/1.json')).toBe(bytes);
    expect(await f.commands.delete({ target: created.target })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await f.commands.delete({ target: moved.target })).toEqual({ ok: true });
    const recreated = value(await f.commands.create({ kind: 'pages', name: 'renamed', scopeId: 'common', document: doc() }));
    expect(recreated.target.incarnation).not.toBe(created.target.incarnation);
    const restarted = f.make(); await restarted.initialize();
    expect(await restarted.target('pages', 'renamed')).toEqual(recreated.target);
  });
  it('serializes competing saves and cancels a definite stale-sequence refusal without retaining a lock', async () => {
    const f = fixture(); await f.commands.initialize();
    const made = value(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: doc() }));
    const results = await Promise.all([1, 2].map(() => f.commands.save({ target: made.target, draftId: made.draftId, document: doc(2) })));
    expect(results).toEqual([{ ok: true }, { ok: false, code: 'CONFLICT' }]);
    expect(f.persistence.read()!.active).toBeNull();
    expect(await f.commands.save({ target: made.target, draftId: made.draftId, document: doc(3) })).toEqual({ ok: true });
  });
  it.each(['bytes', 'metadata'])('retains indefinite uncertain state after an unknown %s outcome, including restart', async (where) => {
    const f = fixture(); await f.commands.initialize();
    const made = value(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: doc() }));
    if (where === 'bytes') f.pages.failAfterPut = () => {
      throw new Error('Lost reply after actual local write');
    }; else f.failFinal();
    await expect(f.commands.save({ target: made.target, draftId: made.draftId, document: doc(2) })).rejects.toMatchObject({ status: 503 });
    expect(f.persistence.read()!.active).not.toBeNull(); expect(f.persistence.read()!.operations.at(-1)!.state).toBe('uncertain');
    await expect(f.make().initialize()).rejects.toMatchObject({ status: 503 });
    const writes = f.pages.writes;
    await expect(f.commands.delete({ target: made.target })).rejects.toMatchObject({ status: 503 });
    expect(f.pages.writes).toBe(writes);
  });
  it('refuses retained orphan bytes and cross-scope requests without adoption or mutating I/O', async () => {
    const f = fixture(); f.pages.data.set('article/drafts/retained.json', '{"private":"conserved"}'); await f.commands.initialize();
    expect(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: doc() })).toEqual({ ok: false, code: 'ALREADY_EXISTS' });
    expect(await f.commands.create({ kind: 'pages', name: 'other', scopeId: 'foreign', document: doc() })).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(f.pages.writes).toBe(0); expect(f.pages.data.get('article/drafts/retained.json')).toContain('conserved');
  });
  it('runs strict shared publication rules and returns bounded issues to the local writer', async () => {
    const f = fixture(); await f.commands.initialize();
    const made = value(await f.commands.create({ kind: 'pages', name: 'article', scopeId: 'common', document: { ...doc(), previewOverride: 'secret-preview' } }));
    const response = await f.commands.publish({ target: made.target, draftId: made.draftId });
    expect(response).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION', issues: [expect.stringContaining('secret-preview')] });
    expect(JSON.stringify(response)).not.toContain('"document"');
    expect(f.persistence.read()!.operations.at(-1)!.state).toBe('cancelled');
    expect(f.persistence.read()!.active).toBeNull();
  });
});

function actorFixture() {
  const pages = new Disk(); const prefabs = new Disk(); const app = new Disk(); const files = new Disk();
  files.data.set('current/public/modules.json', JSON.stringify([{ id: REF, reference: { namespace: 'local', type: 'component', name: 'Page', version: '1.0.0' } }]));
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const sql = { exec: (query: string, ...bindings: unknown[]) => {
    if (!bindings.length && query.includes(';')) {
      db.exec(query); return { toArray: () => [] };
    }
    const statement = db.prepare(query);
    const rows = statement.columns().length ? statement.all(...bindings as never[]) : (statement.run(...bindings as never[]), []);
    return { toArray: () => rows };
  } };
  const write = { accessKeyId: 'TESTWRITE', secretAccessKey: 'synthetic-write-secret' }; const read = { accessKeyId: 'TESTREAD', secretAccessKey: 'synthetic-read-secret' };
  const env: IDevContentEnv & { PROVIDERS: string } = { PAGES: pages, PREFABS: prefabs, APP: app, FILES: files, DEFAULT_PROVIDER_ORIGIN: 'http://127.0.0.1:49999/',
    DEV_CONTENT_PROFILE, DEV_CONTENT_ROOT: 'a'.repeat(64), DEV_CONTENT_BOOTSTRAP: 'b'.repeat(96), DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60000),
    PROVIDERS: JSON.stringify([{ name: 'dev', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: 'http://127.0.0.1:49999/__mosetta_s3__/', bucket: 'content', credentials: read } },
      { name: 'dev', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'http://127.0.0.1:49999/__mosetta_s3__/', bucket: 'content', credentials: write } }]) };
  const actor = new DevContentProject({ storage: { sql, transactionSync: <T>(run: () => T) => {
    db.exec('BEGIN'); try {
      const result = run(); db.exec('COMMIT'); return result;
    } catch (error) {
      db.exec('ROLLBACK'); throw error;
    }
  } }, blockConcurrencyWhile: <T>(run: () => Promise<T>) => run() }, env);
  Object.assign(env, { DEV_CONTENT_PROJECT: { idFromName: (name: string) => name, get: () => actor } });
  return { env, actor, pages, db, read, write };
}

describe('real dev entrypoint and private local session boundary', () => {
  it('builds fresh callbacks only for verified local source and keeps the original session deadline', async () => {
    const f = actorFixture(); const principal = (await f.actor.context(null, true))!;
    const props: unknown[] = [];
    const ctx = { exports: { DevCallerOutbound: (input: { props: unknown }) => {
      props.push(input.props); return { fetch: () => Promise.resolve(new Response()) };
    } } } as unknown as IHostContext;
    const run = devContentExecution(principal, f.env, ctx, 'http://127.0.0.1:49999');
    const request = new Request('http://127.0.0.1:49999/api/server-action/example');
    const local = { moduleId: 'local-content', source: { store: 'provider-private' as const, path: 'content.js', integrity: 'sha256-synthetic' }, sourceUrl: 'http://127.0.0.1:49999/private/content.js', endpoint: null };
    const first = await run(request, local); const second = await run(request, local);
    expect(first).not.toBeInstanceOf(Response); expect(second).not.toBeInstanceOf(Response); expect(props).toHaveLength(2);
    expect(props[0]).not.toBe(props[1]); expect(props[0]).toMatchObject({ principal: { expiresAtMs: principal.expiresAtMs } });
    await run(request, { ...local, sourceUrl: 'https://foreign.invalid/private/content.js' }); expect(props).toHaveLength(2);
    f.db.prepare('DELETE FROM dev_content_sessions WHERE hash = ?').run(principal.session);
    await run(request, local); expect(props).toHaveLength(2);
  });
  it('requires a WRITE signature or one-use browser bootstrap, never READ or forged HTTP identity', async () => {
    const f = actorFixture();
    const body = JSON.stringify({ action: 'create', input: { kind: 'pages', name: 'article', scopeId: 'common', document: doc() } });
    const url = 'http://127.0.0.1:49999/__mosetta__/content/commands';
    expect((await worker.fetch(new Request(url, { method: 'POST', body, headers: { 'x-mosetta-identity': '{"may":["*"]}' } }), f.env)).status).toBe(403);
    const signedRead = await signRequest({ method: 'POST', url, body, credentials: f.read });
    expect((await worker.fetch(new Request(url, { method: 'POST', body, headers: { ...signedRead } }), f.env)).status).toBe(403);
    const signedWrite = await signRequest({ method: 'POST', url, body, credentials: f.write });
    const created = await worker.fetch(new Request(url, { method: 'POST', body, headers: { ...signedWrite } }), f.env);
    expect(created.status).toBe(200); expect(await created.json()).toMatchObject({ ok: true, target: { accessVersion: 1 } });
    const metaUrl = 'http://127.0.0.1:49999/__mosetta_s3__/content/pages/article/page.json';
    const meta = await worker.fetch(new Request(metaUrl, { headers: { ...await signRequest({ method: 'GET', url: metaUrl, credentials: f.read }) } }), f.env);
    expect(JSON.parse(meta.headers.get('x-mosetta-resource-target')!)).toMatchObject({ accessVersion: 1 });
    expect(await meta.json()).toMatchObject({ live: null });
    const login = new Request('http://127.0.0.1:49999/__mosetta__/dev/session?key=' + f.env.DEV_CONTENT_BOOTSTRAP);
    const answer = await handleDevContentBootstrap(login, f.env, '/__mosetta__/dev/session');
    expect(answer!.status).toBe(303); expect(answer!.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await handleDevContentBootstrap(login, f.env, '/__mosetta__/dev/session'))!.status).toBe(403);
    const cookie = answer!.headers.get('set-cookie')!.split(';')[0];
    const principal = await devContentContext(new Request(url, { headers: { cookie, origin: new URL(url).origin } }), f.env, false);
    expect(principal).not.toBeNull();
    expect(f.db.prepare('SELECT hash FROM dev_content_sessions').all().some((one) => one.hash === cookie.split('=')[1])).toBe(false);
    expect(await devContentContext(new Request(url, { headers: { cookie, authorization: 'invalid' } }), f.env, false)).toBeNull();
    const target = await f.actor.target('pages', 'article') as IContentMutationTarget;
    const deleted = await worker.fetch(new Request(url, { method: 'POST', headers: { cookie, origin: 'http://127.0.0.1:49999' }, body: JSON.stringify({ action: 'delete', input: { target } }) }), f.env);
    expect(await deleted.json()).toEqual({ ok: true });
  });
  it('keeps callback destinations and original deadlines fixed, with no HTTP credential fallback', async () => {
    const f = actorFixture(); const principal = (await f.actor.context(null, true))!;
    const request = new Request('http://127.0.0.1:49999/__mosetta__/content/commands', { method: 'POST', body: '{}' });
    expect(devContentCallbackRequest(request, { origin: 'http://127.0.0.1:49999', principal }).headers.has('cookie')).toBe(false);
    expect(() => devContentCallbackRequest(new Request('http://elsewhere.invalid/api/server-action/x'), { origin: 'http://127.0.0.1:49999', principal })).toThrow();
    expect(() => devContentCallbackRequest(request, { origin: 'http://127.0.0.1:49999', principal: { ...principal, expiresAtMs: 0 } })).toThrow();
    expect(() => devContentCallbackRequest(new Request(request, { headers: { authorization: 'Bearer any' } }), { origin: 'http://127.0.0.1:49999', principal })).toThrow();
  });
});
