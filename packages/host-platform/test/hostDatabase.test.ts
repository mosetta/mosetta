import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Errors } from '@mosetta/core';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { DATABASE_PATH, handleHostDatabase, isDatabasePath } from '../src/host/hostDatabase';
import { serveHost } from '../src/host/host';
import type { IHostConfig } from '../src/host/hostConfigTypes';

function createSqliteRpc(): { readonly raw: DatabaseSync; readonly rpc: IDatabaseRpc; readonly counts: { query: number; batch: number } } {
  const raw = new DatabaseSync(':memory:');
  const counts = { query: 0, batch: 0 };

  function execOne(sql: string, params: readonly unknown[]): IDatabaseQuery {
    const stmt = raw.prepare(sql);
    const bindArgs = params as Array<null | number | bigint | string | Uint8Array>;
    const upper = sql.trimStart().toUpperCase();
    const returnsRows = upper.startsWith('SELECT') || upper.startsWith('WITH') || upper.startsWith('PRAGMA') || upper.startsWith('EXPLAIN');
    if (returnsRows) {
      const objects = stmt.all(...bindArgs) as Array<Record<string, unknown>>;
      const cols = stmt.columns().map((col) => col.name);
      const rows = objects.map((obj) => cols.map((col) => obj[col]));
      return { columns: cols, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0 };
    }
    const info = stmt.run(...bindArgs);
    return {
      columns: [],
      rows: [],
      changes: Number(info.changes ?? 0),
      lastRowId: Number(info.lastInsertRowid ?? 0),
      rowsRead: 0,
      rowsWritten: Number(info.changes ?? 0),
    };
  }

  const rpc: IDatabaseRpc = {
    query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
      counts.query += 1;
      try {
        return Promise.resolve(execOne(sql, params));
      } catch (caught) {
        return Promise.reject(Errors.toError(caught));
      }
    },
    batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
      counts.batch += 1;
      try {
        return Promise.resolve(statements.map((s) => execOne(s.sql, s.params)));
      } catch (caught) {
        return Promise.reject(Errors.toError(caught));
      }
    },
    migrate(_migrations: readonly IMigration[]): Promise<string[]> {
      return Promise.resolve([]);
    },
  };
  return { raw, rpc, counts };
}

function seedAppDb(raw: DatabaseSync): void {
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO _mosetta_migrations (name, applied_at) VALUES
      ('0001_create_products', '2026-12-20T09:00:00.000Z'),
      ('0002_create_notes', '2026-12-22T14:30:00.000Z');
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      price REAL NOT NULL CHECK (price >= 0),
      meta TEXT,
      payload BLOB
    );
    INSERT INTO products (sku, name, price, meta, payload) VALUES
      ('SKU-1', 'Alpha Widget', 19.5, '{"tags":["a","b"]}', X'deadbeef'),
      ('SKU-2', 'Beta Gadget', 42.0, NULL, NULL),
      ('SKU-3', 'Gamma Tool', 7.25, '{"featured":true}', X'010203');
    CREATE TABLE notes (
      body TEXT NOT NULL
    );
    INSERT INTO notes (body) VALUES ('First note'), ('Second note');
    CREATE TABLE memberships (
      org TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (org, user_id)
    );
    INSERT INTO memberships (org, user_id, role) VALUES ('acme', 'u1', 'admin');
  `);
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`https://demo.mosetta.dev${DATABASE_PATH}${path}`, {
    headers: { 'content-type': 'application/json', origin: 'https://demo.mosetta.dev', ...init?.headers },
    ...init,
  });
}

describe('hostDatabase HTTP endpoints over real SQLite IDatabaseRpc', () => {
  const openDbs: DatabaseSync[] = [];
  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  function setup(): ReturnType<typeof createSqliteRpc> {
    const db = createSqliteRpc();
    openDbs.push(db.raw);
    seedAppDb(db.raw);
    return db;
  }

  it('recognizes database paths and returns 501 when no app database is bound', async () => {
    expect(isDatabasePath('/__mosetta__/database')).toBe(true);
    expect(isDatabasePath('/__mosetta__/database/tables')).toBe(true);
    expect(isDatabasePath('/__mosetta__/databases')).toBe(false);

    const res = await handleHostDatabase(req('/tables'), { rpc: null, owner: true });
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
  });

  it('lists tables + _mosetta_migrations in O(1) RPC calls regardless of table count', async () => {
    const small = setup();
    const resSmall = await handleHostDatabase(req('/tables'), { rpc: small.rpc, owner: true });
    expect(resSmall.status).toBe(200);
    const bodySmall = await resSmall.json() as {
      available: boolean;
      owner: boolean;
      tables: Array<{ name: string; rowCount: number }>;
      migrationsTable: { exists: boolean; count: number; migrations: Array<{ name: string; appliedAt: string }> };
    };
    expect(bodySmall.available).toBe(true);
    expect(bodySmall.owner).toBe(true);
    expect(bodySmall.tables).toEqual([
      { name: 'memberships', rowCount: 1, readOnly: false },
      { name: 'notes', rowCount: 2, readOnly: false },
      { name: 'products', rowCount: 3, readOnly: false },
    ]);
    expect(bodySmall.migrationsTable.exists).toBe(true);
    expect(bodySmall.migrationsTable.count).toBe(2);
    expect(bodySmall.migrationsTable.migrations.map((m) => m.name)).toEqual([
      '0002_create_notes',
      '0001_create_products',
    ]);
    const smallRpcCalls = small.counts.query + small.counts.batch;

    // Add 30 more tables and verify RPC round-trips stay identical (O(1): 1 query + 1 batch).
    const big = createSqliteRpc();
    openDbs.push(big.raw);
    for (let i = 0; i < 30; i += 1) {
      big.raw.exec(`CREATE TABLE t_${i} (id INTEGER PRIMARY KEY); INSERT INTO t_${i} VALUES (${i});`);
    }
    const resBig = await handleHostDatabase(req('/tables'), { rpc: big.rpc, owner: false });
    expect(resBig.status).toBe(200);
    const bodyBig = await resBig.json() as { tables: unknown[]; owner: boolean };
    expect(bodyBig.tables).toHaveLength(30);
    expect(bodyBig.owner).toBe(false);
    expect(big.counts.query + big.counts.batch).toBe(smallRpcCalls);
  });

  it('reads table schema, paginated rows, sorting, search, BLOBs, and rejects sqlite_* or invalid sort', async () => {
    const { rpc } = setup();
    const res = await handleHostDatabase(req('/table?name=products&limit=2&offset=0&sort=price&dir=desc'), { rpc, owner: false });
    expect(res.status).toBe(200);
    const data = await res.json() as {
      table: string;
      readOnly: boolean;
      owner: boolean;
      pkMode: string;
      pkColumns: string[];
      total: number;
      rows: Array<{ pk: Record<string, unknown>; values: Record<string, unknown> }>;
      columns: Array<{ name: string; pk: number }>;
    };
    expect(data.table).toBe('products');
    expect(data.readOnly).toBe(false);
    expect(data.owner).toBe(false);
    expect(data.pkMode).toBe('pk');
    expect(data.pkColumns).toEqual(['id']);
    expect(data.total).toBe(3);
    expect(data.rows.map((r) => r.values.sku)).toEqual(['SKU-2', 'SKU-1']);
    expect(data.rows[1].values.payload).toEqual({ __mosettaType: 'blob', byteLength: 4, previewHex: 'deadbeef' });

    const searched = await handleHostDatabase(req('/table?name=products&q=Gamma'), { rpc, owner: false });
    expect(searched.status).toBe(200);
    const searchData = await searched.json() as { total: number; rows: Array<{ values: Record<string, unknown> }> };
    expect(searchData.total).toBe(1);
    expect(searchData.rows[0].values.sku).toBe('SKU-3');

    // Implicit rowid table
    const notesRes = await handleHostDatabase(req('/table?name=notes'), { rpc, owner: true });
    expect(notesRes.status).toBe(200);
    const notesData = await notesRes.json() as { pkMode: string; rows: Array<{ pk: Record<string, unknown>; values: Record<string, unknown> }> };
    expect(notesData.pkMode).toBe('rowid');
    expect(notesData.rows[0]).toEqual({ pk: { _rowid_: 1 }, values: { body: 'First note' } });

    // Security rejections
    expect((await handleHostDatabase(req('/table?name=sqlite_schema'), { rpc, owner: true })).status).toBe(404);
    expect((await handleHostDatabase(req('/table?name=products&sort=id;DROP%20TABLE%20products'), { rpc, owner: true })).status).toBe(400);
    expect((await handleHostDatabase(req('/table'), { rpc, owner: true })).status).toBe(400);
  });

  it('enforces owner-only mutations, _mosetta_migrations read-only, and clean SQLite constraint errors', async () => {
    const { raw, rpc } = setup();

    // Non-owner blocked with 403 on PATCH, POST, DELETE without changing DB
    for (const [method, body] of [
      ['PATCH', { table: 'products', pk: { id: 1 }, column: 'name', value: 'Hacked' }],
      ['POST', { table: 'products', values: { sku: 'SKU-9', name: 'Bad', price: 1 } }],
      ['DELETE', { table: 'products', pk: { id: 1 } }],
    ] as const) {
      const denied = await handleHostDatabase(req('/row', { method, body: JSON.stringify(body) }), { rpc, owner: false });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: 'OWNER_ONLY' } });
    }
    expect(raw.prepare('SELECT COUNT(*) AS c FROM products').get()).toEqual({ c: 3 });

    // Owner blocked on _mosetta_migrations
    for (const [method, body] of [
      ['PATCH', { table: '_mosetta_migrations', pk: { name: '0001_create_products' }, column: 'applied_at', value: 'x' }],
      ['POST', { table: '_mosetta_migrations', values: { name: 'fake', applied_at: 'now' } }],
      ['DELETE', { table: '_mosetta_migrations', pk: { name: '0001_create_products' } }],
    ] as const) {
      const ro = await handleHostDatabase(req('/row', { method, body: JSON.stringify(body) }), { rpc, owner: true });
      expect(ro.status).toBe(403);
      expect(await ro.json()).toMatchObject({ error: { code: 'READ_ONLY_TABLE' } });
    }
    expect(raw.prepare('SELECT COUNT(*) AS c FROM _mosetta_migrations').get()).toEqual({ c: 2 });

    // Owner PATCH (including setting NULL), composite PK PATCH, rowid PATCH
    const patchOk = await handleHostDatabase(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'products', pk: { id: 1 }, column: 'meta', value: null }) }),
      { rpc, owner: true },
    );
    expect(patchOk.status).toBe(200);
    expect(raw.prepare('SELECT meta FROM products WHERE id = 1').get()).toEqual({ meta: null });

    const patchComposite = await handleHostDatabase(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'memberships', pk: { org: 'acme', user_id: 'u1' }, column: 'role', value: 'owner' }) }),
      { rpc, owner: true },
    );
    expect(patchComposite.status).toBe(200);
    expect(raw.prepare('SELECT role FROM memberships WHERE org = \'acme\' AND user_id = \'u1\'').get()).toEqual({ role: 'owner' });

    const patchRowid = await handleHostDatabase(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'notes', pk: { _rowid_: 2 }, column: 'body', value: 'Updated note' }) }),
      { rpc, owner: true },
    );
    expect(patchRowid.status).toBe(200);
    expect(raw.prepare('SELECT body FROM notes WHERE _rowid_ = 2').get()).toEqual({ body: 'Updated note' });

    // Owner POST (insert) + UNIQUE / CHECK constraint violations
    const insertOk = await handleHostDatabase(
      req('/row', { method: 'POST', body: JSON.stringify({ table: 'products', values: { sku: 'SKU-4', name: 'Delta', price: 99 } }) }),
      { rpc, owner: true },
    );
    expect(insertOk.status).toBe(201);
    expect(await insertOk.json()).toMatchObject({ ok: true, changes: 1 });

    const dupSku = await handleHostDatabase(
      req('/row', { method: 'POST', body: JSON.stringify({ table: 'products', values: { sku: 'SKU-4', name: 'Dup', price: 10 } }) }),
      { rpc, owner: true },
    );
    expect(dupSku.status).toBe(409);
    expect(await dupSku.json()).toMatchObject({ error: { code: 'CONSTRAINT_UNIQUE' } });

    const badPrice = await handleHostDatabase(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'products', pk: { id: 1 }, column: 'price', value: -5 }) }),
      { rpc, owner: true },
    );
    expect(badPrice.status).toBe(400);
    expect(await badPrice.json()).toMatchObject({ error: { code: 'CONSTRAINT_VIOLATION' } });

    // Owner DELETE + missing row 404
    const delOk = await handleHostDatabase(
      req('/row', { method: 'DELETE', body: JSON.stringify({ table: 'products', pk: { id: 2 } }) }),
      { rpc, owner: true },
    );
    expect(delOk.status).toBe(200);
    expect((await handleHostDatabase(
      req('/row', { method: 'DELETE', body: JSON.stringify({ table: 'products', pk: { id: 9999 } }) }),
      { rpc, owner: true },
    )).status).toBe(404);
  });

  it('executes read-only SQL queries with truncation, blocks mutations, and enforces timeout', async () => {
    const { raw, rpc } = setup();
    const res = await handleHostDatabase(
      req('/query', { method: 'POST', body: JSON.stringify({ sql: 'SELECT sku, price FROM products ORDER BY id', limit: 2 }) }),
      { rpc, owner: false },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { columns: string[]; rows: unknown[][]; rowCount: number; truncated: boolean; limit: number; durationMs: number };
    expect(body.columns).toEqual(['sku', 'price']);
    expect(body.rows).toEqual([['SKU-1', 19.5], ['SKU-2', 42]]);
    expect(body.rowCount).toBe(2);
    expect(body.truncated).toBe(true);
    expect(body.limit).toBe(2);
    expect(body.durationMs).toBeGreaterThanOrEqual(0);

    const pragma = await handleHostDatabase(
      req('/query', { method: 'POST', body: JSON.stringify({ sql: 'PRAGMA table_info(products)' }) }),
      { rpc, owner: false },
    );
    expect(pragma.status).toBe(200);

    const blocked = await handleHostDatabase(
      req('/query', { method: 'POST', body: JSON.stringify({ sql: 'DELETE FROM products' }) }),
      { rpc, owner: true },
    );
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toMatchObject({ error: { code: 'READ_ONLY_VIOLATION' } });
    expect(raw.prepare('SELECT COUNT(*) AS c FROM products').get()).toEqual({ c: 3 });

    // Timeout enforcement
    const slowRpc: IDatabaseRpc = {
      query: () => new Promise(() => undefined),
      batch: () => Promise.resolve([]),
      migrate: () => Promise.resolve([]),
    };
    const timedOut = await handleHostDatabase(
      req('/query', { method: 'POST', body: JSON.stringify({ sql: 'SELECT 1' }) }),
      { rpc: slowRpc, owner: false, queryTimeoutMs: 15 },
    );
    expect(timedOut.status).toBe(408);
    expect(await timedOut.json()).toMatchObject({ error: { code: 'QUERY_TIMEOUT' } });
  });

  it('rejects unsupported methods and unknown subpaths cleanly', async () => {
    const { rpc } = setup();
    expect((await handleHostDatabase(req('/tables', { method: 'POST' }), { rpc, owner: true })).status).toBe(405);
    expect((await handleHostDatabase(req('/table', { method: 'POST' }), { rpc, owner: true })).status).toBe(405);
    expect((await handleHostDatabase(req('/row', { method: 'GET' }), { rpc, owner: true })).status).toBe(405);
    expect((await handleHostDatabase(req('/query', { method: 'GET' }), { rpc, owner: true })).status).toBe(405);
    expect((await handleHostDatabase(req('/unknown', { method: 'GET' }), { rpc, owner: true })).status).toBe(404);
  });

  it('wires /__mosetta__/database/* through serveHost with full session & owner enforcement', async () => {
    const { rpc } = setup();
    const dummyRunner = { fetch: () => Promise.resolve(new Response('unexpected', { status: 500 })) } as unknown as FactoryGate;

    function configFor(caller: { id: string; may: Array<{ projectId: string; permission: string; scopeId: string }> } | null): IHostConfig {
      return {
        providers: [],
        providerOrigin: 'https://demo.mosetta.dev',
        publicOrigin: 'https://demo.mosetta.dev',
        sessionSecret: null,
        authOrigin: null,
        people: new Map(),
        projectId: 'proj-demo',
        editPages: ['/workbench'],
        loader: null,
        translator: null,
        platformDomain: null,
        databaseGrant: (projectId) => (projectId === 'proj-demo' ? () => rpc : undefined),
        identity: {
          caller: () => Promise.resolve(caller ? {
            person: { id: caller.id, login: `${caller.id}@example.com`, via: 'session' },
            proof: { kind: 'session' as const, issuedAt: 1, expiresAt: 9_999_999_999, via: [] },
            current: { projectId: 'proj-demo', may: caller.may, scopeIds: ['common'] },
          } : null),
          forward: (_req, send) => send(_req),
          delegate: () => Promise.reject(new Error('unused')),
        },
      };
    }

    // Anonymous -> 401
    expect((await serveHost(req('/tables'), configFor(null), dummyRunner, undefined)).status).toBe(401);

    // Signed-in non-member -> 403
    expect((await serveHost(req('/tables'), configFor({ id: 'stranger', may: [] }), dummyRunner, undefined)).status).toBe(403);

    // Editor (non-owner) -> can read tables & run SELECT, blocked 403 on PATCH /row
    const editorConfig = configFor({ id: 'ed1', may: [{ projectId: 'proj-demo', permission: 'content.read', scopeId: 'common' }] });
    const edRead = await serveHost(req('/tables'), editorConfig, dummyRunner, undefined);
    expect(edRead.status).toBe(200);
    expect(await edRead.json()).toMatchObject({ available: true, owner: false });

    const edWrite = await serveHost(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'products', pk: { id: 1 }, column: 'name', value: 'No' }) }),
      editorConfig,
      dummyRunner,
      undefined,
    );
    expect(edWrite.status).toBe(403);

    // Owner -> can read & mutate
    const ownerConfig = configFor({ id: 'own1', may: [{ projectId: 'proj-demo', permission: '*', scopeId: '*' }] });
    const ownWrite = await serveHost(
      req('/row', { method: 'PATCH', body: JSON.stringify({ table: 'products', pk: { id: 1 }, column: 'name', value: 'Alpha v2' }) }),
      ownerConfig,
      dummyRunner,
      undefined,
    );
    expect(ownWrite.status).toBe(200);
  });
});
