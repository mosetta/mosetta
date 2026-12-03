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
});
