import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from '../src/sql.mjs';
import { bindSqlite, openSqlite, restoreSqliteDump, splitSqlStatements } from '../src/sqlite.mjs';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sqlite-engine-'));
  vi.stubEnv('MOSETTA_SQL_BINARY', undefined);
  vi.stubEnv('MOSETTA_SQL_SHA256', undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { force: true, recursive: true });
});

it('borrows an existing connection without changing its row format or owning its transaction', () => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  try {
    db.exec('create table items (v integer); begin; insert into items values (1)');
    const storage = bindSqlite(db);
    expect(storage).not.toHaveProperty('close');
    storage.transaction(() => storage.sql.exec('insert into items values (?)', 2));
    expect(() => storage.transaction(() => {
      storage.sql.exec('insert into items values (3)');
      throw new Error('test abort');
    })).toThrow('test abort');
    expect(db.isTransaction).toBe(true);
    expect(db.prepare('pragma foreign_keys').get()).toEqual({ foreign_keys: 0 });
    expect(db.prepare('select v from items order by v').all()).toEqual([{ v: 1 }, { v: 2 }]);
    expect([...storage.sql.exec('select v as x, v+1 as x from items order by v').raw()]).toEqual([[1, 2], [2, 3]]);
    db.exec('rollback');
    expect(storage.sql.exec('select * from items').toArray()).toEqual([]);
  } finally {
    db.close();
  }
});

it('selects SQLite on unsupported hosts only and rejects unsupported server options', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  await expect(createServer({ path: root })).rejects.toThrow(/Windows/);
  const server = await createServer({ path: root, engine: 'auto' });
  expect(server.engine).toBe('sqlite');
  expect(server.port).toBe(0);
  expect(server.role).toBe('primary');
  expect(server.alive).toBe(true);
  await server.close();
  expect(server.alive).toBe(false);
  await expect(createServer({ path: root, engine: 'other' as 'auto' })).rejects.toThrow(/engine/);
  for (const key of ['listen', 'primaryPort', 'shutdownTimeoutMs', 'binary', 'sha256', 'replication', 'compatibility', 'maxActiveNamespaces']) {
    await expect(createServer({ path: root, engine: 'sqlite', [key]: false })).rejects.toThrow(key);
  }
  await expect(createServer({ path: root, engine: 'auto', listen: true })).rejects.toThrow(/listen/);
  vi.stubEnv('MOSETTA_SQL_BINARY', 'incomplete.node');
  await expect(createServer({ path: root, engine: 'auto' })).rejects.toThrow(/absolute/);
});

it('refuses pre-existing data, native roles and fenced directories without modifying them', async () => {
  const options = { path: root, engine: 'sqlite' } as const;
  const marker = join(root, '.mosetta-role');
  writeFileSync(join(root, 'old.sqlite'), 'existing');
  await expect(createServer(options)).rejects.toThrow(/directory/);
  writeFileSync(marker, 'primary\n');
  await expect(createServer(options)).rejects.toThrow(/directory/);
  expect(readFileSync(marker, 'utf8')).toBe('primary\n');
  writeFileSync(marker, 'sqlite\n');
  writeFileSync(join(root, '.mosetta-fenced'), '');
  await expect(createServer(options)).rejects.toThrow(/directory/);
});

it('preserves positional values and duplicate columns and rejects invalid statements before mutation', async () => {
  const server = await createServer({ path: root, engine: 'sqlite' });
  try {
    await expect(server.database('missing').execute('select 1')).rejects.toThrow(/Missing/);
    const db = await server.createDatabase('con');
    await expect(server.createDatabase('con')).rejects.toThrow(/exists/);
    await db.execute('create table items (id integer primary key, b blob)');
    await expect(db.execute('insert into items values (1,null); select 1')).rejects.toThrow(/one SQL/);
    await expect(db.execute('select ?')).rejects.toThrow(/parameters/);
    await expect(db.execute('select :named')).rejects.toThrow(/positional/);
    for (const invalid of [Infinity, NaN, 2 ** 53, 2n ** 64n, new Uint8Array(new SharedArrayBuffer(1))]) {
      await expect(db.execute('select ?', [invalid])).rejects.toThrow(/value/);
    }
    const result = await db.execute('WITH n(i) AS (SELECT ?) INSERT INTO items SELECT i,? FROM n RETURNING id,b', [1, Buffer.alloc(0)]);
    expect(result).toEqual({ columns: ['id', 'b'], rows: [[1n, Buffer.alloc(0)]], affected: 1n, lastInsertId: 1n, replicationIndex: null });
    const data = await db.execute('select ? as x,? as x,?,?,\'?\' /* ? */', [null, 1.25, 2n, 'hi']);
    expect(data.rows).toEqual([[null, 1.25, 2n, 'hi', '?']]);
  } finally {
    await server.close();
  }
});

it('rolls back unfinished sessions on both return and failure, persists committed writes only', async () => {
  const options = { path: root, engine: 'sqlite' } as const;
  const server = await createServer(options);
  try {
    const db = await server.createDatabase('sample');
    await db.execute('create table items (v integer)');
    for (const end of ['commit', 'return', 'throw']) {
      const session = db.withSession(async tx => {
        await tx.execute('begin');
        await tx.execute('insert into items values (1)');
        if (end === 'throw') throw new Error('test abort');
        if (end === 'commit') await tx.execute('commit');
      });
      if (end === 'throw') await expect(session).rejects.toThrow(/abort/);
      else await session;
    }
  } finally {
    await server.close();
  }
  const reopened = await createServer(options);
  try {
    expect((await reopened.database('sample').execute('select * from items')).rows).toEqual([[1n]]);
  } finally {
    await reopened.close();
  }
});

it('executes scripts with comments, quoted names and trigger bodies in nested synchronous transactions', () => {
  const store = openSqlite(join(root, 'nested', 'local.sqlite'));
  const sql = store.sql;
  try {
    const script = `
      -- ; discarded
      create table [log;] (value);
      create table "source" (id);
      create temp trigger log_insert after insert on source begin
        insert into [log;] values (case when new.id then 'it''s;ok' else 'no' end);
        insert into [log;] values (new.id);
      end; /* ; */`;
    expect(splitSqlStatements(script)).toHaveLength(3);
    sql.exec(script);
    expect(() => sql.exec('select * from source').one()).toThrow(/no rows/);
    expect(() => sql.exec('select ?', {})).toThrow(/parameter/);
    expect(sql.exec(' -- no query').rowsRead).toBe(0);
    store.transaction(() => {
      store.transaction(() => sql.exec('insert into source values (?)', true));
      expect(() => store.transaction(() => {
        sql.exec('insert into source values (?)', false);
        throw new Error('abort');
      })).toThrow(/abort/);
    });
    expect(() => store.transaction(() => Promise.resolve())).toThrow(/synchronous/);
    expect(sql.exec('select * from [log;]').toArray()).toEqual([{ value: 'it\'s;ok' }, { value: 1 }]);
    expect(sql.exec('select value from [log;] where value = ?', 1).one()).toEqual({ value: 1 });
    const data = sql.exec('select ?, ?, ?, ?', undefined, new ArrayBuffer(0), new Uint8Array([5]), 2n);
    expect([...data.raw()]).toEqual([[null, new Uint8Array(), new Uint8Array([5]), 2]]);
  } finally {
    store.close();
    store.close();
  }
});

it.skipIf(typeof DatabaseSync.prototype.setAuthorizer !== 'function')('limits dump restoration to a single staging database', () => {
  const restore = (name: string, sql: string): string[] => restoreSqliteDump(join(root, name), Buffer.from(sql));
  expect(restore('good', 'pragma foreign_keys=on; create table users (name text)')).toEqual(['users']);
  expect(() => restore('good', 'drop table users')).toThrow(/exists/);
  expect(() => restore('nul', 'select 1;\0')).toThrow(/NUL/);
  expect(() => restore('bad', 'pragma writable_schema=on')).toThrow();
  expect(() => restore('open', 'begin;')).toThrow(/unfinished/);
  expect(() => restore('attach', 'attach \':memory:\' as other')).toThrow();
  expect(() => restore('function', 'select load_extension(\'file\')')).toThrow();
  expect(() => restore('module', 'create virtual table t using unknown')).toThrow();
});
