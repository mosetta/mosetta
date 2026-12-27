import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { HranaShardRouter } from '@mosetta/sqlite-http';
import { registryRecoveryDump } from '../src/registryRecoveryDump';
import { SqldDumpClient } from '../src/sqldDumpClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe('registry disaster recovery', () => {
  it('retains the person and session history but excludes recoverable bearer data and invalidates pre-restore sessions', () => {
    const source = encoder.encode(`BEGIN TRANSACTION;
CREATE TABLE identity_sessions(id TEXT PRIMARY KEY, revoked_at INTEGER);
CREATE TABLE browser_session(slot_id TEXT PRIMARY KEY, access TEXT, refresh TEXT);
CREATE TABLE users(id TEXT PRIMARY KEY);
INSERT INTO identity_sessions VALUES('old-family',NULL);
COMMIT;
BEGIN TRANSACTION;
INSERT INTO identity_sessions VALUES('second-family',NULL);
INSERT INTO users VALUES('test-user');
-- dump fixture with a multiline field containing a semicolon
INSERT INTO "browser_session" VALUES('local','synthetic;\naccess','synthetic-refresh');
COMMIT;`);
    // Both old dumps restored directly and newly sanitized backups follow the same policy.
    const restored = registryRecoveryDump(registryRecoveryDump(source));
    const sql = decoder.decode(restored);
    expect(sql).not.toContain('synthetic');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(sql);
      expect(db.prepare('SELECT * FROM users').all()).toEqual([{ id: 'test-user' }]);
      expect(db.prepare('SELECT * FROM browser_session').all()).toEqual([]);
      expect(db.prepare('SELECT id FROM identity_sessions WHERE revoked_at IS NULL').all()).toEqual([]);
      expect(db.prepare('SELECT count(*) AS n FROM identity_sessions').get()?.n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('uses the project shard for both database namespaces and reports an unreachable shard', async () => {
    const shardRouter = new HranaShardRouter({
      shards: [{ id: 'one', url: 'http://one', namespaceMode: 'header' }, { id: 'two', url: 'http://two', namespaceMode: 'path' }],
      overrides: { site1: 'one', site2: 'two' },
    });
    const requests: string[] = [];
    const transport: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const namespace = new Headers(init?.headers).get('x-namespace') ?? '';
      requests.push(`${url.host}${url.pathname}:${namespace}`);
      return Promise.resolve(new Response('BEGIN; CREATE TABLE example (id INTEGER); COMMIT;'));
    };
    const client = new SqldDumpClient({ url: 'http://registry', shardRouter, fetch: transport });
    for (const namespace of ['default', 'app-site1', 'internal-site1', 'app-site2', 'internal-site2']) await client.dumpNamespace(namespace);
    expect(requests).toEqual(['registry/dump:', 'one/dump:app-site1', 'one/dump:internal-site1', 'two/ns/app-site2/dump:', 'two/ns/internal-site2/dump:']);
    const unavailable = new SqldDumpClient({ url: 'http://registry', shardRouter, fetch: () => Promise.resolve(new Response(null, { status: 503 })) });
    await expect(unavailable.dumpNamespace('internal-site2')).rejects.toThrow('503');
    const wrongRoute = new SqldDumpClient({ url: 'http://registry', shardRouter, fetch: () => Promise.resolve(new Response('Not found', { status: 404 })) });
    await expect(wrongRoute.dumpNamespace('internal-site2')).rejects.toThrow('did not confirm');
  });

  it('drops pre-existing triggers before replaying a registry dump so embedded-SQL startup triggers do not collide with restored rows', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS vps_mutable_objects (bucket TEXT NOT NULL, object_key TEXT NOT NULL, body TEXT, PRIMARY KEY(bucket, object_key));
        CREATE TABLE IF NOT EXISTS vps_binding_clock (bucket TEXT NOT NULL, object_key TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(bucket, object_key)) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS vps_binding_clock_INSERT AFTER INSERT ON vps_mutable_objects
          WHEN NEW.object_key GLOB 'projects/*/releases/bindings/*'
          BEGIN
            INSERT INTO vps_binding_clock(bucket, object_key, generation) VALUES(NEW.bucket, NEW.object_key, 'auto-gen');
          END;
      `);

      const dumpSql = encoder.encode(`BEGIN TRANSACTION;
CREATE TABLE IF NOT EXISTS vps_mutable_objects (bucket TEXT NOT NULL, object_key TEXT NOT NULL, body TEXT, PRIMARY KEY(bucket, object_key));
INSERT INTO vps_mutable_objects VALUES('mosetta-code','projects/platform/releases/bindings/abc','{}');
CREATE TABLE IF NOT EXISTS vps_binding_clock (bucket TEXT NOT NULL, object_key TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(bucket, object_key)) WITHOUT ROWID;
INSERT INTO vps_binding_clock VALUES('mosetta-code','projects/platform/releases/bindings/abc','original-gen');
CREATE TRIGGER IF NOT EXISTS vps_binding_clock_INSERT AFTER INSERT ON vps_mutable_objects
  WHEN NEW.object_key GLOB 'projects/*/releases/bindings/*'
  BEGIN
    INSERT INTO vps_binding_clock(bucket, object_key, generation) VALUES(NEW.bucket, NEW.object_key, 'auto-gen');
  END;
COMMIT;`);

      const encodeCell = (v: unknown) => (v === null || v === undefined ? { type: 'null' } : { type: 'text', value: typeof v === 'string' ? v : JSON.stringify(v) });
      const encodeRows = (rows: Array<Record<string, unknown>>, cols: Array<{ name: string }>) => rows.map((r) => cols.map((c) => encodeCell(r[c.name])));
      const hranaFetch: typeof fetch = (_input, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {
          requests: Array<{
            type: string;
            sql?: string;
            stmt?: { sql: string; want_rows?: boolean };
          }>;
        };
        const results = body.requests.map((req) => {
          if (req.type === 'close') return { type: 'ok', response: { type: 'close' } };
          if (req.type === 'sequence' && req.sql) {
            db.exec(req.sql);
            return { type: 'ok', response: { type: 'sequence' } };
          }
          const sql = req.stmt?.sql ?? '';
          if (req.stmt?.want_rows) {
            const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
            const cols = rows.length ? Object.keys(rows[0]).map((name) => ({ name })) : [];
            return { type: 'ok', response: { type: 'execute', result: { cols, rows: encodeRows(rows, cols) } } };
          }
          db.exec(sql);
          return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [] } } };
        });
        return Promise.resolve(new Response(JSON.stringify({ results }), { status: 200, headers: { 'content-type': 'application/json' } }));
      };

      const client = new SqldDumpClient({ url: 'http://sqld:8080', fetch: hranaFetch });
      await client.restoreNamespace('default', dumpSql);

      expect(db.prepare('SELECT generation FROM vps_binding_clock').all()).toEqual([{ generation: 'original-gen' }]);
      expect(db.prepare('SELECT name FROM sqlite_master WHERE type = \'trigger\'').all()).toEqual([{ name: 'vps_binding_clock_INSERT' }]);
    } finally {
      db.close();
    }
  });

  it('preserves valid statement terminators when SQL statements end with trailing -- comments', () => {
    const source = encoder.encode(
      'BEGIN TRANSACTION;\nCREATE TABLE t (id TEXT) -- trailing comment\n;\nCREATE TABLE u (id TEXT);\nINSERT INTO t VALUES (\'row--with-dashes\');\nCOMMIT;\n',
    );
    const output = registryRecoveryDump(registryRecoveryDump(source));
    const sql = decoder.decode(output);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(sql);
      expect(db.prepare('SELECT id FROM t').all()).toEqual([{ id: 'row--with-dashes' }]);
      expect(db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name').all()).toEqual([
        { name: 't' },
        { name: 'u' },
      ]);
    } finally {
      db.close();
    }
    expect(registryRecoveryDump(new Uint8Array())).toEqual(new Uint8Array());
  });
});
