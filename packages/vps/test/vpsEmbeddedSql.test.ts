import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VpsPermissionIndexes } from '../src/vpsPermissionIndexes';
import { VpsMutableObjects } from '../src/vpsMutableObjects';
import { SqlBrowserSessionStore } from '@mosetta/auth-service';
import { VpsDatabaseRegistry } from '../src/vpsDatabaseRegistry';
import { VpsEmbeddedSql } from '../src/vpsEmbeddedSql';
import type { IVpsEmbeddedSql } from '../src/vpsEmbeddedSql';
import { resolveVpsConfig } from '../src/vpsEnvConfig';

const fixture = {
  SQLD_URL: 'http://127.0.0.1:18080', SQLD_PRIMARY_URL: 'http://127.0.0.1:18080',
  SQLD_NAMESPACE_URL: 'http://127.0.0.1:18080', SQLD_NAMESPACE_MODE: 'header',
  SQLD_ADMIN_URL: 'http://127.0.0.1:18081',
} as const;

const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type THandle = ReturnType<IVpsEmbeddedSql['database']>;
type TExecute = THandle['execute'];

function connection(db: DatabaseSync): Pick<THandle, 'execute'> {
  const execute: TExecute = (sql, args = []) => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    const columns = stmt.columns().map(column => column.name);
    if (!columns.length) {
      const { changes, lastInsertRowid } = stmt.run(...args);
      return Promise.resolve({ columns, rows: [], affected: BigInt(changes), lastInsertId: BigInt(lastInsertRowid) });
    }
    const rows = stmt.all(...args).map(row => columns.map(name => row[name]));
    return Promise.resolve({ columns, rows, affected: 0n, lastInsertId: null });
  };
  return { execute };
}

// Preserve the native lease boundary without requiring a platform binary for unit tests.
function sqliteHandle(path: string): THandle {
  const withSession: THandle['withSession'] = async callback => {
    const db = new DatabaseSync(path);
    try {
      return await callback(connection(db));
    } finally {
      db.close();
    }
  };
  return { withSession, execute: (sql, args) => withSession(s => s.execute(sql, args)) };
}

function setup(role: 'primary' | 'worker' = 'primary') {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-vps-db-'));
  directories.push(dir);
  const local = sqliteHandle(join(dir, 'replica'));
  const server: IVpsEmbeddedSql = {
    role: role === 'worker' ? 'replica' : 'primary',
    database: vi.fn((name: string, options?: { consistency: 'primary' }) => {
      if (role === 'worker' && !options?.consistency) return local;
      return sqliteHandle(join(dir, name));
    }),
  };
  const http = vi.fn<typeof fetch>((input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.startsWith('/v1/namespaces/')) return Promise.resolve(Response.json({}));
    const namespace = request.headers.get('x-namespace');
    const reply = (rows: unknown[]) => ({ type: 'ok', response: {
      type: 'execute', result: { cols: [{ name: 'ns' }], rows },
    } });
    return Promise.resolve(Response.json({
      results: [reply([]), reply([[{ type: 'text', value: namespace }]]), { type: 'ok', response: { type: 'close' } }],
    }));
  });
  const config = resolveVpsConfig({ ...fixture, MOSETTA_CLUSTER_ROLE: role });
  const options = { config, runtime: { embeddedSql: server }, baseFetch: http, now: Date.now, mediaProfile: null };
  return { registry: new VpsDatabaseRegistry(options), options, http, server };
}

describe('embedded VPS registry and tenant databases', () => {
  it('leases one connection per resource step, sees live changes and discards state even on failure', async () => {
    const { registry } = setup();
    expect(setup('worker').registry.withResourceDatabase).toBeUndefined();
    const run = registry.withResourceDatabase!;
    const strong = registry.strongRegistryDb!;
    await strong.prepare('CREATE TABLE rights (revision INTEGER)').run();
    await strong.prepare('INSERT INTO rights VALUES (1)').run();
    const later = await run(async db => {
      await db.prepare('CREATE TEMP TABLE local_state (n INTEGER)').run();
      const read = db.prepare('SELECT revision FROM rights');
      expect(await read.first()).toEqual({ revision: 1 });
      await strong.prepare('UPDATE rights SET revision=2').run();
      const pair = await Promise.all([read.first(), db.prepare('SELECT count(*) AS n FROM local_state').first()]);
      expect(pair).toEqual([{ revision: 2 }, { n: 0 }]);
      return read;
    });
    await expect(later.first()).rejects.toThrow(/closed/);
    await expect(run(db => db.prepare('SELECT * FROM local_state').all())).rejects.toThrow(/no such table/);
    await expect(run(db => db.batch([]))).rejects.toThrow(/Unexpected transaction/);
    await expect(run(db => db.prepare('SELECT revision FROM rights').first())).resolves.toEqual({ revision: 2 });
  });

  it('reuses a conditional index read lease without retaining the body or validators', async () => {
    vi.useFakeTimers();
    const { registry, server } = setup();
    const db = registry.strongRegistryDb!;
    const config = resolveVpsConfig({
      S3_INTERNAL_ENDPOINT: 'http://garage:3900', S3_MUTABLE_OBJECTS_SQL: '1',
      S3_ACCESS_KEY_ID: 'publisher', S3_SECRET_ACCESS_KEY: 'test',
    });
    const legacy = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
    const store = new VpsMutableObjects(config, db, { fetch: legacy, now: Date.now, indexDatabase: registry.indexDatabase });
    await store.ready();
    const key = 'projects/alpha/index.json';
    const read = (headers: Record<string, string>) => store.publicIndex(key, new Request('https://code.test/' + key, { headers }), legacy);
    const seed = (body: string | null, etag: string | null) => db.prepare('INSERT OR REPLACE INTO vps_mutable_objects VALUES (?,?,?,?,?,?)')
      .bind(config.codeBucket, key, body === null ? null : new TextEncoder().encode(body), etag, 'application/json', 'no-cache').run();
    await seed('old', '"v1"');
    const handles = vi.mocked(server.database).mock.calls;
    const baseline = handles.length;
    expect(await (await read({}))?.text()).toBe('old');
    expect(handles).toHaveLength(baseline);
    const headers = { 'if-none-match': 'W/"v1"' };
    expect((await read(headers))?.status).toBe(304);
    expect(handles.slice(baseline)).toEqual([['default', { consistency: 'primary' }]]);
    expect((await read({ ...headers, 'if-match': '"wrong"' }))?.status).toBe(412);
    await seed('current', '"v2"');
    const updated = await read(headers);
    expect(updated?.status).toBe(200);
    expect(updated?.headers.get('etag')).toBe('"v2"');
    expect(await updated?.text()).toBe('current');
    await seed(null, null);
    expect((await read({ 'if-none-match': '*' }))?.status).toBe(404);
    expect(handles).toHaveLength(baseline + 1);
    expect(legacy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(36);
  });

  it('rechecks committed index changes and prevents TEMP leakage after a warm guard', async () => {
    vi.useFakeTimers();
    const { registry, server } = setup();
    const db = registry.strongRegistryDb!;
    const run = registry.withResourceDatabase!;
    await db.prepare('CREATE TABLE vps_mutable_objects(bucket,object_key,etag,body)').run();
    await db.prepare('INSERT INTO vps_mutable_objects VALUES (?,?,?,?)').bind('b', 'key', 'v1', 'data').run();
    const read = () => run(lease => lease.prepare(VpsPermissionIndexes.matchStatement)
      .bind(JSON.stringify([['b', 'key', 'v1']])).first());
    const start = vi.mocked(server.database).mock.calls.length;
    expect(await read()).toEqual({ matched: 1 });
    await db.prepare('UPDATE vps_mutable_objects SET etag = ?').bind('v2').run();
    expect(await read()).toEqual({ matched: 0 });
    expect(vi.mocked(server.database).mock.calls.length).toBe(start + 1);
    await run(lease => lease.prepare('CREATE TEMP TABLE scratch(value)').run());
    expect(vi.mocked(server.database).mock.calls.length).toBe(start + 2);
    await expect(run(lease => lease.prepare('SELECT value FROM scratch').all())).rejects.toThrow(/no such table/);
  });

  it('sees committed session revocations across short lookups and never reuses temporary RPC state', async () => {
    const { registry } = setup();
    const strong = registry.strongRegistryDb!;
    const rpc = registry.registryRpc!;
    await rpc.query(`CREATE TABLE browser_session(slot_id TEXT PRIMARY KEY, revision INTEGER);
      INSERT INTO browser_session VALUES ('a',1),('b',5)`, []);
    const lookup = (slot: string) => strong.prepare(SqlBrowserSessionStore.lookupStatement).bind(slot).first();
    const first = await Promise.all([lookup('a'), lookup('b')]);
    expect(first).toEqual([{ slot_id: 'a', revision: 1 }, { slot_id: 'b', revision: 5 }]);
    await strong.batch([strong.prepare('DELETE FROM browser_session WHERE slot_id=?').bind('a')]);
    await rpc.query(`CREATE TEMP TABLE browser_session(slot_id TEXT PRIMARY KEY, revision INTEGER);
      INSERT INTO browser_session VALUES ('a',7)`, []);
    expect(await lookup('a')).toBeNull();
    expect(await lookup('b')).toEqual({ slot_id: 'b', revision: 5 });
  });

  it('scopes index reads to the current resource operation and clears detached continuations', async () => {
    const { registry } = setup();
    const run = registry.withResourceDatabase!;
    const detached: Promise<unknown>[] = [];
    let finish!: () => void;
    const wait = new Promise<void>(resolve => {
      finish = resolve;
    });
    const pair = await Promise.all([1, 2].map(n => run(async db => {
      expect(registry.indexDatabase()).toBe(db);
      await db.prepare('SELECT ? AS n').bind(n).first();
      expect(registry.indexDatabase()).toBe(db);
      detached.push(wait.then(registry.indexDatabase));
      return db;
    })));
    expect(pair[0]).not.toBe(pair[1]);
    expect(registry.indexDatabase()).toBeUndefined();
    finish();
    expect(await Promise.all(detached)).toEqual([undefined, undefined]);
  });

  it('waits for a read lease at capacity while allowing registry writes', async () => {
    const { registry } = setup();
    const run = registry.withResourceDatabase!;
    const strong = registry.strongRegistryDb!;
    const wait = Promise.withResolvers<void>();
    const readers = Array.from({ length: 4 }, () => run(async db => {
      expect(db).not.toBe(strong);
      await wait.promise;
    }));
    const next = vi.fn((db: typeof strong) => {
      expect(db).not.toBe(strong);
      expect(registry.indexDatabase()).toBe(db);
      return db.prepare('SELECT count(*) AS n FROM writes').first();
    });
    const queued = run(next);
    try {
      await strong.batch([strong.prepare('CREATE TABLE writes (n INTEGER)')]);
      expect(next).not.toHaveBeenCalled();
    } finally {
      wait.resolve();
      await Promise.all(readers);
    }
    expect(await queued).toEqual({ n: 0 });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('uses a replica for ordinary lookups, primary for both strong handles, and the protected tenant path', async () => {
    const { registry, http, server } = setup('worker');
    const local = registry.registryDb!;
    const strong = registry.strongRegistryDb!;
    const rpc = registry.registryRpc!;
    await local.prepare('CREATE TABLE stale (n INTEGER)').run();
    await strong.prepare('CREATE TABLE active (n INTEGER)').run();
    await rpc.batch([{ sql: 'INSERT INTO active VALUES (?)', params: [7] }]);
    expect(await strong.prepare('SELECT * FROM active').first()).toEqual({ n: 7 });
    expect(await local.prepare('SELECT name FROM sqlite_master').all()).toEqual({ results: [{ name: 'stale' }] });
    await expect(rpc.query('SELECT * FROM stale', [])).rejects.toThrow(/no such table/);
    expect(http).not.toHaveBeenCalled();
    const tenant = registry.openAppDatabase('demo')!;
    expect((await tenant.query('SELECT 1', [])).rows).toEqual([['app-demo']]);
    expect((await registry.openInternalDatabase('demo')!.query('SELECT 1', [])).rows).toEqual([['internal-demo']]);
    expect(http).toHaveBeenCalledTimes(4);
    expect(server.database).toHaveBeenCalledTimes(2);
    expect(server.database).toHaveBeenCalledWith('default', { consistency: 'primary' });
    expect(server.database).toHaveBeenCalledWith('default');
  });

  it('keeps admin provisioning and deletion but executes primary tenant queries natively', async () => {
    const { registry, http } = setup();
    const app = registry.openAppDatabase('one')!;
    const internal = registry.openInternalDatabase('one')!;
    expect(http).not.toHaveBeenCalled();
    await app.query('CREATE TABLE data (value INTEGER); INSERT INTO data VALUES (42)', []);
    expect((await app.query('SELECT * FROM data', [])).rows).toEqual([[42]]);
    await expect(internal.query('SELECT * FROM data', [])).rejects.toThrow(/no such table/);
    await expect(registry.openAppDatabase('two')!.query('SELECT * FROM data', [])).rejects.toThrow(/no such table/);
    await registry.destroyProjectDatabases('one');
    await app.query('SELECT 1', []);
    expect(http.mock.calls.map(([url, init]) => [url instanceof Request ? url.url : url.toString(), init?.method])).toEqual([
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/app-one/create', 'POST'],
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/internal-one/create', 'POST'],
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/app-two/create', 'POST'],
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/internal-one', 'DELETE'],
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/app-one', 'DELETE'],
      [fixture.SQLD_ADMIN_URL + '/v1/namespaces/app-one/create', 'POST'],
    ]);
    http.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(registry.openAppDatabase('offline')!.query('SELECT 1', [])).rejects.toMatchObject({ status: 503 });
  });

  it('matches portable bindings and result values on single queries, prepares and batches', async () => {
    const { registry } = setup();
    const db = registry.registryDb!;
    const rpc = registry.registryRpc!;
    expect(await rpc.query(' -- empty script', [])).toMatchObject({ rows: [], changes: 0 });
    expect(await rpc.batch([])).toEqual([]);
    await rpc.query('CREATE TABLE records (id INTEGER PRIMARY KEY, label TEXT, payload BLOB)', []);
    const binary = new Uint8Array([0, 1, 200, 3]);
    const stmt = db.prepare('INSERT INTO records VALUES (?,?,?)');
    expect(await db.batch([
      stmt.bind(1, 'λ', new DataView(binary.buffer, 1, 2)), stmt.bind(2n, null, binary.buffer),
    ])).toEqual([{ meta: { changes: 1 } }, { meta: { changes: 1 } }]);
    expect(await db.prepare('SELECT * FROM records WHERE id = ?').bind(true).first()).toEqual({
      id: 1, label: 'λ', payload: new Uint8Array([1, 200]),
    });
    expect(await db.prepare('SELECT * FROM records WHERE id = ?').bind(false).first()).toBeNull();
    expect(await rpc.query('INSERT INTO records (label) VALUES (?)', ['hello'])).toMatchObject({
      lastRowId: 3, changes: 1, rowsWritten: 1,
    });
    expect(await rpc.query('SELECT ? AS a, ? AS b, ? AS c, ? AS d', [undefined, 1.25, 4n, false])).toEqual({
      columns: ['a', 'b', 'c', 'd'], rows: [[null, 1.25, 4, 0]], changes: 0,
      lastRowId: 0, rowsRead: 1, rowsWritten: 0,
    });
    await expect(db.batch([registry.strongRegistryDb!.prepare('SELECT 1')])).rejects.toThrow(/this database/);
    for (const arg of [{}, Infinity, Number.MAX_SAFE_INTEGER + 1, new Uint8Array(new SharedArrayBuffer(1))]) {
      await expect(rpc.query('SELECT ?', [arg])).rejects.toThrow(/parameter/);
    }
  });

  it('keeps scripts on one connection and rolls back unfinished and failed transactions', async () => {
    const rpc = setup().registry.registryRpc!;
    const result = await rpc.query(`
      CREATE TABLE source (id INTEGER PRIMARY KEY);
      CREATE TABLE derived (n INTEGER);
      CREATE TRIGGER record_insert AFTER INSERT ON source BEGIN
        INSERT INTO derived VALUES (CASE WHEN new.id > 0 THEN new.id ELSE 0 END);
        INSERT INTO derived VALUES (new.id + 1);
      END;
      BEGIN; INSERT INTO source VALUES (3); COMMIT;
      SELECT * FROM derived ORDER BY n;`, []);
    expect(result.rows).toEqual([[3], [4]]);
    await rpc.query('BEGIN; INSERT INTO source VALUES (4)', []);
    await expect(rpc.query('BEGIN; INSERT INTO source VALUES (5); INSERT INTO source VALUES (3)', [])).rejects.toThrow(/UNIQUE/);
    const invalid = [{ sql: 'INSERT INTO source VALUES (6)', params: [] }, { sql: 'INSERT INTO source VALUES (3)', params: [] }];
    await expect(rpc.batch(invalid)).rejects.toMatchObject({ statementIndex: 1 });
    for (const sql of ['/* external */ COMMIT', '-- comment\n END', 'SAVEPOINT s', 'SELECT 1; COMMIT']) {
      await expect(rpc.batch([invalid[0], { sql, params: [] }])).rejects.toThrow(/transaction control/);
    }
    expect((await rpc.query('SELECT id FROM source', [])).rows).toEqual([[3]]);
  });

  it('applies migrations once, preserves foreign keys and rolls back a failed migration ledger', async () => {
    const rpc = setup().registry.openAppDatabase('site')!;
    const init = [{ name: 'init', sql: 'CREATE TABLE p (n INTEGER PRIMARY KEY); CREATE TABLE c (n INTEGER REFERENCES p(n))' }];
    const applied = await Promise.all([rpc.migrate(init), rpc.migrate(init)]);
    expect(applied.flat()).toEqual(['init']);
    await expect(rpc.migrate([{ name: 'fail', sql: 'CREATE TABLE discard (n); INSERT INTO c VALUES (7)' }]))
      .rejects.toMatchObject({ migrationName: 'fail' });
    await expect(rpc.query('SELECT * FROM discard', [])).rejects.toThrow(/no such table/);
    await expect(rpc.query('INSERT INTO c VALUES (?)', [7])).rejects.toThrow(/FOREIGN KEY/);
    expect((await rpc.query('SELECT name FROM _mosetta_migrations', [])).rows).toEqual([['init']]);
  });

  it('bounds native sessions and serializes batches for the same database', async () => {
    const { server } = setup();
    const sql = new VpsEmbeddedSql(server);
    const rpc = sql.open('default');
    await rpc.query('CREATE TABLE t(id INTEGER PRIMARY KEY)', []);
    const writes = Array.from({ length: 129 }, (_, n) => rpc.batch([{ sql: 'INSERT INTO t VALUES (?)', params: [n] }]));
    await expect(rpc.batch([{ sql: 'SELECT 1', params: [] }])).rejects.toThrow(/queue full/);
    await Promise.all(writes);
    expect((await rpc.query('SELECT count(*) FROM t', [])).rows).toEqual([[129]]);
    const reads = Array.from({ length: 16 }, (_, n) => sql.open('app-' + n).query('SELECT 1; SELECT 2', []));
    expect((await Promise.all(reads)).every(r => r.rows[0][0] === 2)).toBe(true);
  });

  it('fails closed on role mismatch, missing lifecycle endpoints or shards', () => {
    const { options } = setup();
    for (const override of [
      { MOSETTA_CLUSTER_ROLE: 'worker' as const }, { SQLD_ADMIN_URL: '' }, { SQLD_NAMESPACE_URL: '' },
      { SQLD_SHARDS: 'http://shard:8082|http://admin:8081' },
    ]) {
      const config = resolveVpsConfig({ ...options.config.env, ...override });
      expect(() => new VpsDatabaseRegistry({ ...options, config })).toThrow(/Embedded SQL/);
    }
  });
});
