import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  HranaDatabaseRpc,
  HranaError,
  HranaNamespacePool,
  HranaSqlDatabase,
  HranaValueCodec,
  SqlMigrationRunner,
  SqlScriptSplitter,
  SqliteValidationError,
  applySqlMigrations,
  decodeHranaValue,
  encodeHranaValue,
  splitSqlStatements,
} from '../src/index';
import type {
  IHranaBatchResult,
  IHranaPipelineRequest,
  IHranaPipelineResponse,
  IHranaStmt,
  IHranaStmtResult,
  THranaBatchCond,
  THranaStreamResult,
  THranaValue,
} from '../src/index';
import {
  NodeSqliteDatabase,
  NodeSqliteDatabaseRpc,
  NodeSqliteProjectPool,
} from '../src/nodeSqlite';
import { REGISTRY_MIGRATIONS, SqlRegistry } from '../../tenancy/src/tenancy';
import type { ISqlDatabase } from '../../tenancy/src/tenancy';
import { databaseOf } from '../../server-action/src/server/server';
import type { IDatabaseRpc, IMigration } from '../../server-action/src/server/server';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityAuthorizationCodes,
  IdentitySecrets,
} from '../../identity/src/identity';
import {
  IdentityReplies,
  SqlBrowserSessionStore,
  browserSession,
  createIdentityRuntime,
} from '../../auth-service/src/auth-service';
import type { IIdentityRuntime } from '../../auth-service/src/auth-service';
import {
  ProjectPermissionCatalogues,
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
} from '../../host-platform/src/host-platform';

// ---- Realistic in-memory Hrana HTTP v2 (/v2/pipeline) + sqld admin mock backed by node:sqlite ----

interface IMockHranaRecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function hranaValueToSqlite(val: THranaValue): SQLInputValue {
  switch (val.type) {
    case 'null':
      return null;
    case 'integer':
      return Number(val.value);
    case 'float':
      return val.value;
    case 'text':
      return val.value;
    case 'blob':
      return HranaValueCodec.decode(val) as Uint8Array;
    default:
      throw new Error(`unexpected hrana value: ${JSON.stringify(val)}`);
  }
}

function sqliteValueToHrana(val: unknown): THranaValue {
  if (val === null || val === undefined) return { type: 'null' };
  if (typeof val === 'bigint') return { type: 'integer', value: val.toString() };
  if (typeof val === 'number') {
    if (Number.isSafeInteger(val)) return { type: 'integer', value: String(val) };
    return { type: 'float', value: val };
  }
  if (typeof val === 'string') return { type: 'text', value: val };
  if (val instanceof Uint8Array) return HranaValueCodec.encode(val);
  throw new Error(`unexpected sqlite output value: ${typeof val}`);
}

function evalHranaCond(cond: THranaBatchCond, okSteps: readonly boolean[]): boolean {
  switch (cond.type) {
    case 'ok':
      return okSteps[cond.step] === true;
    case 'error':
      return okSteps[cond.step] === false;
    case 'not':
      return !evalHranaCond(cond.cond, okSteps);
    case 'and':
      return cond.conds.every((sub) => evalHranaCond(sub, okSteps));
    case 'or':
      return cond.conds.some((sub) => evalHranaCond(sub, okSteps));
    default:
      return false;
  }
}

function execHranaStmt(db: DatabaseSync, stmt: IHranaStmt): IHranaStmtResult {
  const args = (stmt.args ?? []).map(hranaValueToSqlite);
  const prepared = db.prepare(stmt.sql);
  const cols = prepared.columns().map((c) => ({ name: c.name, decltype: c.type }));
  if (cols.length > 0 && stmt.want_rows !== false) {
    const records = prepared.all(...args);
    const rows = records.map((rec) => cols.map((col) => sqliteValueToHrana(rec[col.name])));
    return {
      cols,
      rows,
      affected_row_count: 0,
      last_insert_rowid: null,
      rows_read: rows.length,
      rows_written: 0,
    };
  }
  const result = prepared.run(...args);
  const changes = Number(result.changes);
  const lastRowId = result.lastInsertRowid ? String(result.lastInsertRowid) : null;
  return {
    cols: [],
    rows: [],
    affected_row_count: changes,
    last_insert_rowid: lastRowId,
    rows_read: 0,
    rows_written: changes,
  };
}

class MockSqldServer {
  readonly dbs = new Map<string, DatabaseSync>();

  readonly provisionedNamespaces = new Set<string>();

  readonly calls: IMockHranaRecordedCall[] = [];

  readonly executedBatchSqls: string[] = [];

  constructor(private readonly options: { requiredToken?: string; baseHost?: string } = {}) {}

  private dbForNamespace(ns: string): DatabaseSync {
    let db = this.dbs.get(ns);
    if (!db) {
      db = new DatabaseSync(':memory:');
      this.dbs.set(ns, db);
    }
    return db;
  }

  private resolveNamespace(url: URL, headers: Headers): string {
    const pathMatch = /^\/ns\/([^/]+)\/v2\/pipeline$/.exec(url.pathname);
    if (pathMatch) return decodeURIComponent(pathMatch[1]);
    const fromHeader = headers.get('x-namespace');
    if (fromHeader) return fromHeader;
    if (this.options.baseHost && url.hostname.endsWith(`.${this.options.baseHost}`)) {
      return url.hostname.slice(0, -(this.options.baseHost.length + 1));
    }
    return 'default';
  }

  private runBatchSteps(
    db: DatabaseSync,
    steps: readonly { condition?: THranaBatchCond; stmt: IHranaStmt }[],
  ): IHranaBatchResult {
    const stepResults: (IHranaStmtResult | null)[] = [];
    const stepErrors: ({ message: string; code?: string } | null)[] = [];
    const okSteps: boolean[] = [];

    for (const step of steps) {
      const shouldRun = !step.condition || evalHranaCond(step.condition, okSteps);
      if (!shouldRun) {
        stepResults.push(null);
        stepErrors.push(null);
        okSteps.push(false);
        continue;
      }
      this.executedBatchSqls.push(step.stmt.sql);
      try {
        const res = execHranaStmt(db, step.stmt);
        stepResults.push(res);
        stepErrors.push(null);
        okSteps.push(true);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stepResults.push(null);
        stepErrors.push({ message, code: 'SQL_ERROR' });
        okSteps.push(false);
      }
    }
    return { step_results: stepResults, step_errors: stepErrors };
  }

  readonly fetchImpl: typeof fetch = (input, init) => {
    const urlStr = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const url = new URL(urlStr);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsedBody = bodyText ? JSON.parse(bodyText) : null;

    this.calls.push({
      url: urlStr,
      method,
      headers: Object.fromEntries(headers.entries()),
      body: parsedBody,
    });

    if (this.options.requiredToken) {
      const auth = headers.get('authorization');
      if (auth !== `Bearer ${this.options.requiredToken}`) {
        return Promise.resolve(new Response('unauthorized', { status: 401 }));
      }
    }

    // sqld admin API: POST /v1/namespaces/<ns>/create
    const adminMatch = /^\/v1\/namespaces\/([^/]+)\/create$/.exec(url.pathname);
    if (adminMatch && method === 'POST') {
      const ns = decodeURIComponent(adminMatch[1]);
      if (this.provisionedNamespaces.has(ns)) {
        return Promise.resolve(new Response(`namespace ${ns} already exists`, { status: 409 }));
      }
      this.provisionedNamespaces.add(ns);
      this.dbForNamespace(ns);
      return Promise.resolve(Response.json({ status: 'ok', namespace: ns }, { status: 200 }));
    }

    if ((url.pathname === '/v2/pipeline' || /^\/ns\/[^/]+\/v2\/pipeline$/.test(url.pathname)) && method === 'POST') {
      const ns = this.resolveNamespace(url, headers);
      const db = this.dbForNamespace(ns);
      const req = parsedBody as IHranaPipelineRequest;
      const results: THranaStreamResult[] = [];

      for (const streamReq of req.requests) {
        if (streamReq.type === 'close') {
          results.push({ type: 'ok', response: { type: 'close' } });
          continue;
        }
        if (streamReq.type === 'execute') {
          try {
            const stmtRes = execHranaStmt(db, streamReq.stmt);
            results.push({ type: 'ok', response: { type: 'execute', result: stmtRes } });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            results.push({ type: 'error', error: { message, code: 'SQL_ERROR' } });
          }
          continue;
        }
        if (streamReq.type === 'batch') {
          const batchResult = this.runBatchSteps(db, streamReq.batch.steps);
          results.push({ type: 'ok', response: { type: 'batch', result: batchResult } });
          continue;
        }
        if (streamReq.type === 'sequence') {
          try {
            db.exec(streamReq.sql);
            results.push({ type: 'ok', response: { type: 'sequence' } });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            results.push({ type: 'error', error: { message, code: 'SQL_ERROR' } });
          }
        }
      }

      const responsePayload: IHranaPipelineResponse = {
        baton: null,
        base_url: null,
        results,
      };
      return Promise.resolve(Response.json(responsePayload, { status: 200 }));
    }

    return Promise.resolve(new Response('not found', { status: 404 }));
  };

  closeAll(): void {
    for (const db of this.dbs.values()) db.close();
    this.dbs.clear();
  }
}

// ---- Test suite ----

describe('@mosetta/sqlite-http', () => {
  const openServers: MockSqldServer[] = [];
  const openNodeDbs: NodeSqliteDatabase[] = [];
  const openPools: NodeSqliteProjectPool[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const server of openServers.splice(0)) server.closeAll();
    for (const db of openNodeDbs.splice(0)) db.close();
    for (const pool of openPools.splice(0)) pool.closeAll();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('SqlScriptSplitter / splitSqlStatements', () => {
    it('splits DDL scripts cleanly without breaking inside trigger BEGIN...END, CASE...END, quotes, or comments', () => {
      const script = `
        -- Leading comment with ; and BEGIN; END;
        CREATE TABLE items (
          id TEXT PRIMARY KEY,
          "semi;col" TEXT DEFAULT 'a;b''c;d'
        );
        /* Block comment with ; and CREATE TRIGGER */
        CREATE TRIGGER items_audit AFTER UPDATE ON items
        WHEN NEW.id <> 'BEGIN; END;'
        BEGIN
          UPDATE items SET "semi;col" = CASE WHEN NEW.id = 'x' THEN 'y;z' ELSE 'w' END WHERE id = NEW.id;
          INSERT INTO audit_log (id, note) VALUES (NEW.id, 'updated;ok');
        END;
        CREATE TEMPORARY TRIGGER items_del AFTER DELETE ON items BEGIN
          DELETE FROM audit_log WHERE id = OLD.id;
        END;
        -- Trailing comment only; should not emit an empty statement
      `;

      const statements = SqlScriptSplitter.split(script);
      expect(statements).toEqual(splitSqlStatements(script));
      expect(statements).toHaveLength(3);
      expect(statements[0]).toContain('CREATE TABLE items');
      expect(statements[1]).toContain('CREATE TRIGGER items_audit');
      expect(statements[1]).toContain('INSERT INTO audit_log');
      expect(statements[1]).toMatch(/END$/);
      expect(statements[2]).toContain('CREATE TEMPORARY TRIGGER items_del');
      expect(statements[2]).toMatch(/END$/);
    });
  });

  describe('Hrana HTTP v2 client (HranaSqlDatabase, HranaDatabaseRpc, HranaNamespacePool)', () => {
    it('encodes and decodes all Hrana v2 value types accurately', () => {
      expect(encodeHranaValue(null)).toEqual({ type: 'null' });
      expect(encodeHranaValue(undefined)).toEqual({ type: 'null' });
      expect(encodeHranaValue(true)).toEqual({ type: 'integer', value: '1' });
      expect(encodeHranaValue(false)).toEqual({ type: 'integer', value: '0' });
      expect(encodeHranaValue(42)).toEqual({ type: 'integer', value: '42' });
      expect(encodeHranaValue(9007199254740991)).toEqual({ type: 'integer', value: '9007199254740991' });
      expect(encodeHranaValue(123456789012345n)).toEqual({ type: 'integer', value: '123456789012345' });
      expect(encodeHranaValue(3.14)).toEqual({ type: 'float', value: 3.14 });
      expect(encodeHranaValue('hello')).toEqual({ type: 'text', value: 'hello' });

      const sampleBytes = new Uint8Array([0, 1, 2, 254, 255]);
      const encodedBlob = encodeHranaValue(sampleBytes);
      expect(encodedBlob).toEqual({ type: 'blob', base64: 'AAEC/v8=' });
      expect(decodeHranaValue(encodedBlob)).toEqual(sampleBytes);
      expect(decodeHranaValue({ type: 'null' })).toBeNull();
      expect(decodeHranaValue({ type: 'integer', value: '-99' })).toBe(-99);
      expect(decodeHranaValue({ type: 'float', value: 2.5 })).toBe(2.5);
      expect(decodeHranaValue({ type: 'text', value: 'world' })).toBe('world');
      expect(() => encodeHranaValue(Number.NaN)).toThrow(SqliteValidationError);
    });

    it('executes queries, round-trips all value types, enforces foreign keys, and rolls back failed batches atomically', async () => {
      const server = new MockSqldServer({ requiredToken: 'secret-token' });
      openServers.push(server);

      const hranaDb = new HranaSqlDatabase({
        url: 'http://sqld.internal:8080',
        authToken: 'secret-token',
        namespace: 'tenant-alpha',
        fetchImpl: server.fetchImpl,
      });
      // Structural assignability check against @mosetta/tenancy ISqlDatabase
      const db: ISqlDatabase = hranaDb;

      await db.prepare(
        'CREATE TABLE parents (id TEXT PRIMARY KEY);',
      ).run();
      await db.prepare(
        'CREATE TABLE items (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id), count INTEGER, ratio REAL, note TEXT, raw BLOB, empty TEXT);',
      ).run();
      await db.prepare('INSERT INTO parents (id) VALUES (?)').bind('p1').run();

      const payload = new Uint8Array([10, 20, 30, 255]);
      const inserted = await db.prepare(
        'INSERT INTO items (id, parent_id, count, ratio, note, raw, empty) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind('i1', 'p1', 7, 1.25, 'alpha', payload, null).run();
      expect(inserted.meta.changes).toBe(1);

      const first = await db.prepare(
        'SELECT id, parent_id, count, ratio, note, raw, empty FROM items WHERE id = ?',
      ).bind('i1').first<{
        id: string;
        parent_id: string;
        count: number;
        ratio: number;
        note: string;
        raw: Uint8Array;
        empty: string | null;
      }>();
      expect(first).toEqual({
        id: 'i1',
        parent_id: 'p1',
        count: 7,
        ratio: 1.25,
        note: 'alpha',
        raw: payload,
        empty: null,
      });

      // Verify auth header, namespace header, and PRAGMA foreign_keys = ON in pipeline
      const firstCall = server.calls[0];
      expect(firstCall.headers.authorization).toBe('Bearer secret-token');
      expect(firstCall.headers['x-namespace']).toBe('tenant-alpha');
      const firstPipeline = firstCall.body as IHranaPipelineRequest;
      expect(firstPipeline.requests[0]).toEqual({
        type: 'execute',
        stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false },
      });

      // Foreign key constraint violation must fail
      await expect(
        db.prepare('INSERT INTO items (id, parent_id, count) VALUES (?, ?, ?)').bind('bad', 'missing-parent', 1).run(),
      ).rejects.toThrow(HranaError);

      // Atomic batch commit
      const batchRes = await db.batch([
        db.prepare('INSERT INTO items (id, parent_id, count) VALUES (?, ?, ?)').bind('i2', 'p1', 2),
        db.prepare('INSERT INTO items (id, parent_id, count) VALUES (?, ?, ?)').bind('i3', 'p1', 3),
      ]);
      expect(batchRes).toEqual([{ meta: { changes: 1 } }, { meta: { changes: 1 } }]);

      // Atomic batch rollback on constraint error: 'transient' must NOT be persisted
      server.executedBatchSqls.length = 0;
      await expect(db.batch([
        db.prepare('INSERT INTO items (id, parent_id, count) VALUES (?, ?, ?)').bind('transient', 'p1', 9),
        db.prepare('INSERT INTO items (id, parent_id, count) VALUES (?, ?, ?)').bind('i2', 'p1', 999),
      ])).rejects.toThrow(HranaError);

      expect(server.executedBatchSqls).toContain('BEGIN IMMEDIATE');
      expect(server.executedBatchSqls).toContain('ROLLBACK');
      expect(server.executedBatchSqls).not.toContain('COMMIT');

      const allRows = await db.prepare('SELECT id FROM items ORDER BY id').all<{ id: string }>();
      expect(allRows.results.map((r) => r.id)).toEqual(['i1', 'i2', 'i3']);

      // HTTP 401 surfaces as HranaError with status and AppError metadata
      const unauthDb = new HranaSqlDatabase({
        url: 'http://sqld.internal:8080',
        authToken: 'wrong',
        fetchImpl: server.fetchImpl,
      });
      try {
        await unauthDb.prepare('SELECT 1').first();
        expect.unreachable('expected HTTP 401 to reject');
      } catch (error) {
        expect(AppError.isAppError<HranaError>(error, 'HRANA_ERROR')).toBe(true);
        expect(error).toMatchObject({
          name: 'HranaError',
          status: 401,
          retryable: false,
        });
      }
    });

    it('implements IDatabaseRpc (query scripts, atomic batch, idempotent migrations) and works behind databaseOf()', async () => {
      const server = new MockSqldServer();
      openServers.push(server);

      const hranaRpc = new HranaDatabaseRpc({
        url: 'http://sqld.internal:8080',
        fetchImpl: server.fetchImpl,
      });
      // Structural assignability check against @mosetta/server-action IDatabaseRpc
      const rpc: IDatabaseRpc = hranaRpc;

      const migrations: readonly IMigration[] = [
        {
          name: '001_notes',
          sql: `
            CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
            CREATE TRIGGER notes_bump AFTER UPDATE OF body ON notes BEGIN
              UPDATE notes SET version = OLD.version + 1 WHERE id = NEW.id;
            END;
          `,
        },
        {
          name: '002_index',
          sql: 'CREATE INDEX notes_body ON notes (body);',
        },
      ];

      expect(await rpc.migrate(migrations)).toEqual(['001_notes', '002_index']);
      expect(await rpc.migrate(migrations)).toEqual([]);

      // Multi-statement query(script, []) returns the last statement's rows
      const scriptRes = await rpc.query(
        'INSERT INTO notes (id, body) VALUES (\'n1\', \'first\'); SELECT id, body, version FROM notes WHERE id = \'n1\';',
        [],
      );
      expect(scriptRes.columns).toEqual(['id', 'body', 'version']);
      expect(scriptRes.rows).toEqual([['n1', 'first', 1]]);

      // Wrap with Mosetta's D1-shaped databaseOf() client
      const client = databaseOf(rpc);
      await client.prepare('UPDATE notes SET body = ? WHERE id = ?').bind('second', 'n1').run();
      expect(await client.prepare('SELECT body, version FROM notes WHERE id = ?').bind('n1').first()).toEqual({
        body: 'second',
        version: 2,
      });

      // Batch rollback via databaseOf()
      await expect(client.batch([
        client.prepare('INSERT INTO notes (id, body) VALUES (?, ?)').bind('n2', 'ok'),
        client.prepare('INSERT INTO notes (id, body) VALUES (?, ?)').bind('n1', 'duplicate'),
      ])).rejects.toThrow(HranaError);

      const remaining = await client.prepare('SELECT id FROM notes ORDER BY id').all<{ id: string }>();
      expect(remaining.results).toEqual([{ id: 'n1' }]);
    });

    it('provisions namespaces idempotently via HranaNamespacePool and isolates per-project databases', async () => {
      const server = new MockSqldServer({ baseHost: 'db.internal' });
      openServers.push(server);

      const pool = new HranaNamespacePool({
        baseUrl: 'http://db.internal:8080',
        adminUrl: 'http://db.internal:8081',
        namespaceMode: 'subdomain',
        namespacePrefix: 'proj-',
        fetchImpl: server.fetchImpl,
      });

      expect(pool.namespaceFor('Alpha_01')).toBe('proj-alpha-01');

      const firstProvision = await pool.provision('Alpha_01');
      expect(firstProvision).toEqual({ namespace: 'proj-alpha-01', created: true });

      // Cached second call does not re-hit admin API
      const cachedProvision = await pool.provision('Alpha_01');
      expect(cachedProvision).toEqual({ namespace: 'proj-alpha-01', created: false });

      // Fresh pool hitting existing namespace receives 409 and treats it as idempotent OK
      const secondPool = new HranaNamespacePool({
        baseUrl: 'http://db.internal:8080',
        adminUrl: 'http://db.internal:8081',
        namespaceMode: 'subdomain',
        namespacePrefix: 'proj-',
        fetchImpl: server.fetchImpl,
      });
      expect(await secondPool.provision('Alpha_01')).toEqual({ namespace: 'proj-alpha-01', created: false });

      const rpcA = await pool.ensureRpcFor('Alpha_01');
      const rpcB = await pool.ensureRpcFor('Beta_02');
      expect(pool.rpcFor('Alpha_01')).toBe(rpcA);
      expect(pool.grantFor('Beta_02')()).toBe(rpcB);

      await rpcA.query('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'a\', \'1\');', []);
      await rpcB.query('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'a\', \'2\');', []);

      expect((await rpcA.query('SELECT v FROM kv WHERE k = ?', ['a'])).rows).toEqual([['1']]);
      expect((await rpcB.query('SELECT v FROM kv WHERE k = ?', ['a'])).rows).toEqual([['2']]);

      // Verify subdomain URL routing reached `proj-alpha-01.db.internal:8080/v2/pipeline`
      expect(server.calls.some((call) => call.url === 'http://proj-alpha-01.db.internal:8080/v2/pipeline')).toBe(true);
      expect(server.calls.some((call) => call.url === 'http://proj-beta-02.db.internal:8080/v2/pipeline')).toBe(true);
    });

    it('supports path namespaceMode (/ns/<ns>/v2/pipeline) and separate namespaceBaseUrl + adminUrl on HranaNamespacePool', async () => {
      const server = new MockSqldServer();
      openServers.push(server);

      const directClient = new HranaDatabaseRpc({
        url: 'http://caddy:8082',
        namespace: 'proj-1',
        namespaceMode: 'path',
        fetchImpl: server.fetchImpl,
      });
      await directClient.query('CREATE TABLE direct_kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO direct_kv VALUES (\'k\', \'direct\');', []);
      expect((await directClient.query('SELECT v FROM direct_kv WHERE k = ?', ['k'])).rows).toEqual([['direct']]);

      const directCalls = server.calls.filter((call) => call.url === 'http://caddy:8082/ns/proj-1/v2/pipeline');
      expect(directCalls.length).toBeGreaterThanOrEqual(2);
      expect(directCalls[0].headers['x-namespace']).toBeUndefined();

      const pool = new HranaNamespacePool({
        baseUrl: 'http://sqld:8080',
        namespaceBaseUrl: 'http://caddy:8082',
        namespaceMode: 'path',
        namespacePrefix: 'proj-',
        adminUrl: 'http://sqld:8081',
        fetchImpl: server.fetchImpl,
      });

      const rpc1 = await pool.ensureRpcFor('1');
      const rpc2 = await pool.ensureRpcFor('2');

      await rpc1.query('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'x\', \'one\');', []);
      await rpc2.query('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'x\', \'two\');', []);

      expect((await rpc1.query('SELECT v FROM kv WHERE k = ?', ['x'])).rows).toEqual([['one']]);
      expect((await rpc2.query('SELECT v FROM kv WHERE k = ?', ['x'])).rows).toEqual([['two']]);

      expect(server.calls.some((call) => call.url === 'http://sqld:8081/v1/namespaces/proj-1/create' && call.method === 'POST')).toBe(true);
      expect(server.calls.some((call) => call.url === 'http://sqld:8081/v1/namespaces/proj-2/create' && call.method === 'POST')).toBe(true);
      expect(server.calls.some((call) => call.url === 'http://caddy:8082/ns/proj-1/v2/pipeline' && call.headers['x-namespace'] === undefined)).toBe(true);
      expect(server.calls.some((call) => call.url === 'http://caddy:8082/ns/proj-2/v2/pipeline' && call.headers['x-namespace'] === undefined)).toBe(true);
      expect(server.calls.some((call) => call.url.startsWith('http://sqld:8080/'))).toBe(false);
    });

    it('applies all 44 REGISTRY_MIGRATIONS over Hrana /v2/pipeline and passes PRAGMA foreign_key_check', async () => {
      const server = new MockSqldServer();
      openServers.push(server);

      const db: ISqlDatabase = new HranaSqlDatabase({
        url: 'http://sqld.internal:8080',
        fetchImpl: server.fetchImpl,
      });

      const applied = await SqlMigrationRunner.apply(db, REGISTRY_MIGRATIONS);
      expect(applied.length).toBe(REGISTRY_MIGRATIONS.length);
      expect(await applySqlMigrations(db, REGISTRY_MIGRATIONS)).toEqual([]);

      const fkIssues = await db.prepare('PRAGMA foreign_key_check').all();
      expect(fkIssues.results).toEqual([]);

      const registry = new SqlRegistry(db);
      const user = await registry.signIn({
        issuer: 'https://oidc.hrana.test',
        subject: 'sub-hrana',
        login: 'HranaUser',
      });
      await registry.setProjectLimit(user, 2);
      const created = await registry.create({ subdomain: 'hrana-site', owner: user });
      expect(created.ok).toBe(true);
    });
  });

  describe('Node.js node:sqlite adapters (NodeSqliteDatabase, NodeSqliteDatabaseRpc, NodeSqliteProjectPool)', () => {
    it('applies all 44 REGISTRY_MIGRATIONS via applySqlMigrations, passes PRAGMA foreign_key_check, and runs SqlBrowserSessionStore CAS', async () => {
      const nodeDb = new NodeSqliteDatabase(':memory:');
      openNodeDbs.push(nodeDb);
      const db: ISqlDatabase = nodeDb;

      const applied = await applySqlMigrations(db, REGISTRY_MIGRATIONS);
      expect(applied.length).toBe(REGISTRY_MIGRATIONS.length);
      expect(applied.length).toBeGreaterThanOrEqual(44);
      // Re-running is a clean idempotent no-op
      expect(await applySqlMigrations(db, REGISTRY_MIGRATIONS)).toEqual([]);

      // Foreign key integrity check on migrated schema
      const fkIssues = await db.prepare('PRAGMA foreign_key_check').all();
      expect(fkIssues.results).toEqual([]);

      // Exercise SqlRegistry on NodeSqliteDatabase
      const registry = new SqlRegistry(db);
      const owner = await registry.signIn({
        issuer: 'https://oidc.local.test',
        subject: 'sub-alice',
        login: 'Alice',
      });
      await registry.setProjectLimit(owner, 3);
      const created = await registry.create({ subdomain: 'demo-site', owner });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      await registry.setStatus(created.project.id, 'active');
      nodeDb.raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(created.project.id);

      // Exercise SqlBrowserSessionStore CAS serialization on NodeSqliteDatabase
      const catalogues = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json([])), Date.now, 0);
      const authzSource = new RegistryProjectAuthorization(registry, () => [], catalogues);
      const consentSource = new RegistryIdentityConsent(registry, () => [], catalogues, {
        projectsDomain: 'local.test',
        platformDomain: 'platform.local.test',
        cabinetOrigin: 'https://cabinet.platform.local.test',
      });
      const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
      );
      const privateKey = {
        ...await crypto.subtle.exportKey('jwk', keyPair.privateKey),
        kid: 'sqlite-http-k1',
      };
      const issuer = 'https://auth.local.test';
      const siteOrigin = 'https://demo-site.local.test';
      const runtime: IIdentityRuntime = createIdentityRuntime({
        db,
        binding: {
          snapshot: (personId, projectId, fresh) => authzSource.read(personId, projectId, fresh),
          consentTemplates: (personId, resource) => consentSource.templates(personId, resource),
          browserOrigin: (origin, projectId) => consentSource.browser(origin, projectId),
        },
        keys: new AccessKeyRepository({ keys: [privateKey] }, 'sqlite-http-k1'),
        policy: new AccessPassPolicy({ issuer, audience: 'mosetta:test' }),
        cache: new CurrentProjectAccessCache(null, Date.now, 0),
        ttlMs: 0,
      });

      let exchangeCalls = 0;
      let releaseExchange!: () => void;
      const exchangeGate = new Promise<void>((resolve) => {
        releaseExchange = resolve;
      });
      const origBrowser = runtime.exchange.browser.bind(runtime.exchange);
      vi.spyOn(runtime.exchange, 'browser').mockImplementation(async (input) => {
        exchangeCalls += 1;
        await exchangeGate;
        return origBrowser(input);
      });

      const sessions = new SqlBrowserSessionStore(db, () => runtime, () => issuer, {
        pollIntervalMs: 5,
        waitTimeoutMs: 2_000,
      });
      await sessions.ensureSchema();

      const rootTokens = await runtime.manager.open({
        personId: owner.id,
        kind: 'session',
        label: 'Node SQLite Browser',
      });
      const cookie = 'c'.repeat(43);
      const slot = await browserSession(sessions, siteOrigin, cookie);
      const prepared = IdentityReplies.value(
        await slot.prepare({ origin: siteOrigin, projectId: created.project.id, returnTo: '/home' }),
      );
      const slotId = await IdentitySecrets.hash(JSON.stringify([siteOrigin, cookie]));
      const loginRow = await db.prepare('SELECT verifier FROM browser_login WHERE slot_id = ?')
        .bind(slotId)
        .first<{ verifier: string }>();
      expect(loginRow).not.toBeNull();

      const issuedCode = await runtime.codes.issue({
        mode: 'browser',
        clientId: `browser:${siteOrigin}`,
        redirectUri: `${siteOrigin}/__mosetta__/identity/callback`,
        personId: owner.id,
        sessionId: rootTokens.sessionId,
        label: 'Demo Browser',
        challenge: await IdentityAuthorizationCodes.challenge(loginRow!.verifier),
        ceiling: null,
      });

      // Two concurrent callbacks for the same code must serialize via SQL CAS (only 1 exchange)
      const p1 = slot.complete(prepared.state, issuedCode.code);
      const p2 = slot.complete(prepared.state, issuedCode.code);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(exchangeCalls).toBe(1);

      releaseExchange();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(exchangeCalls).toBe(1);
      expect(r1).toEqual({
        ok: true,
        value: { returnTo: '/home', sessionExpiresAt: rootTokens.sessionExpiresAt },
      });
      expect(r2).toEqual(r1);

      const fkAfter = await db.prepare('PRAGMA foreign_key_check').all();
      expect(fkAfter.results).toEqual([]);
    });

    it('supports NodeSqliteDatabaseRpc + NodeSqliteProjectPool in WAL file mode with atomic batch rollback', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-sqlite-http-'));
      tempDirs.push(dir);

      const pool = new NodeSqliteProjectPool({ directory: dir });
      openPools.push(pool);

      const rpcA: IDatabaseRpc = pool.rpcFor('proj-a');
      const rpcB: IDatabaseRpc = pool.rpcFor('proj-b');
      expect(pool.grantFor('proj-a')()).toBe(rpcA);

      // Verify WAL mode and foreign_keys pragma on file-backed DB
      const journalMode = await rpcA.query('PRAGMA journal_mode', []);
      expect(String(journalMode.rows[0]?.[0]).toLowerCase()).toBe('wal');
      const fkMode = await rpcA.query('PRAGMA foreign_keys', []);
      expect(fkMode.rows[0]?.[0]).toBe(1);

      const dbA = databaseOf(rpcA);
      const dbB = databaseOf(rpcB);
      const schema: readonly IMigration[] = [
        { name: '001_kv', sql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL);' },
      ];
      expect(await dbA.migrate(schema)).toEqual({ applied: ['001_kv'] });
      expect(await dbA.migrate(schema)).toEqual({ applied: [] });
      expect(await dbB.migrate(schema)).toEqual({ applied: ['001_kv'] });

      await dbA.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('x', 10).run();
      await dbB.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('x', 20).run();

      // Atomic rollback on duplicate key
      await expect(dbA.batch([
        dbA.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('y', 30),
        dbA.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').bind('x', 99),
      ])).rejects.toThrow();

      expect((await dbA.prepare('SELECT k, v FROM kv ORDER BY k').all()).results).toEqual([{ k: 'x', v: 10 }]);
      expect((await dbB.prepare('SELECT k, v FROM kv ORDER BY k').all()).results).toEqual([{ k: 'x', v: 20 }]);

      expect(fs.existsSync(path.join(dir, 'proj-a.sqlite'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'proj-b.sqlite'))).toBe(true);

      // Standalone NodeSqliteDatabaseRpc also works with :memory:
      const memRpc = new NodeSqliteDatabaseRpc(':memory:');
      try {
        const res = await memRpc.query('CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (5); SELECT n FROM t;', []);
        expect(res.columns).toEqual(['n']);
        expect(res.rows).toEqual([[5]]);
      } finally {
        memRpc.close();
      }
    });
  });
});
