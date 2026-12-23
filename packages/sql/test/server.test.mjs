import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from '@mosetta/sql';

const native = process.env.MOSETTA_SQL_BINARY ? test : test.skip;

test('requires a valid path, role and binary fingerprint before loading native code', async () => {
  await assert.rejects(createServer(), /path/);
  await assert.rejects(createServer({ path: '.', primaryPort: -2 }), /replication/);
  await assert.rejects(createServer({ path: '.', primaryPort: 1, listen: true }), /replication/);
  await assert.rejects(createServer({ path: '.', shutdownTimeoutMs: -1 }), /timeout/);
  await assert.rejects(createServer({ path: '.', binary: 'bad.node' }), /absolute/);
  await assert.rejects(createServer({ path: '.', binary: '/bad.node', sha256: 'x' }), /SHA-256/);
});

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'mosetta-sql-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

native('enforces explicit digests, exclusive ownership and engine separation', async t => {
  const path = await directory(t);
  await assert.rejects(createServer({ path, engine: 'auto', binary: process.env.MOSETTA_SQL_BINARY, sha256: '0'.repeat(64) }), /mismatch/);
  const server = await createServer({ path });
  try {
    assert.equal(server.engine, 'libsql');
    await assert.rejects(createServer({ path }), /already started/);
    await assert.rejects(createServer({ path, engine: 'sqlite' }), /directory/);
  } finally { await server.close(); }
  const sqlite = await directory(t);
  await (await createServer({ path: sqlite, engine: 'sqlite' })).close();
  await assert.rejects(createServer({ path: sqlite }), /role mismatch/);
});

for (const engine of ['sqlite', 'libsql']) {
  const check = (label, run) => (engine === 'sqlite' ? test : native)(engine + ' ' + label, run);
  check('isolates databases and preserves typed values', async t => {
    const path = await directory(t);
    const server = await createServer({ path, engine });
    try {
      assert.equal(server.port, 0);
      assert.equal(server.engine, engine);
      for (const name of ['', '.', '..', '../tmp', 'a/b', 'X', 'foo\0']) {
        assert.throws(() => server.database(name), /name/);
        await assert.rejects(server.createDatabase(name), /name/);
      }
      await assert.rejects(server.database('absent').execute('select 1'));
      const db = await server.createDatabase('alpha');
      const other = await server.createDatabase('beta');
      assert.deepEqual((await db.execute('pragma foreign_keys')).rows, [[1n]]);
      await db.withSession(async tx => {
        assert.deepEqual((await tx.execute('pragma foreign_keys')).rows, [[1n]]);
        await tx.execute('create table parent(id integer primary key)');
        await tx.execute('create table child(id integer references parent(id))');
        await assert.rejects(tx.execute('insert into child values(77)'), /FOREIGN KEY/i);
      });
      await assert.rejects(server.createDatabase('alpha'), /already exists/);
      const args = [null, '雪 🌎', 2.25, 9223372036854775807n, -9223372036854775808n,
        Buffer.from([255, 0]), Buffer.alloc(0)];
      const { rows, columns } = await db.execute('select ? as c,?,?,?,?,?,?', args);
      assert.deepEqual(rows, [args]);
      if (engine === 'sqlite' && (await db.execute('select char(65,0,66)')).rows[0][0] === 'A') {
        await assert.rejects(db.execute('select ?', ['A\0B']), /NUL/);
      } else {
        assert.deepEqual((await db.execute('select ?', ['A\0B'])).rows, [['A\0B']]);
      }
      assert.equal(columns[0], 'c');
      for (const value of [2 ** 53, -9223372036854775809n, NaN, Infinity, {}, true,
        new Uint8Array(new SharedArrayBuffer(8))]) await assert.rejects(db.execute('select ?', [value]));
      await assert.rejects(db.execute('select 1; select 2'));
      await db.execute('create table t(id integer primary key)');
      const result = await db.execute('insert into t values (?)', [9]);
      assert.equal(result.affected, 1n);
      assert.equal(result.lastInsertId, 9n);
      await assert.rejects(db.execute('insert or abort into t values(9)'), /UNIQUE/);
      await assert.rejects(other.execute('select * from t'));
      assert.deepEqual((await db.execute('select * from t')).rows, [[9n]]);
    } finally { await server.close(); }
    await assert.rejects(server.database('alpha').execute('select 1'), /closed/);
  });

  check('sessions keep transaction state private and release slots on errors', async t => {
    const server = await createServer({ path: await directory(t), engine });
    try {
      const db = await server.createDatabase('default');
      await db.execute('create table t(i)');
      let old;
      await db.withSession(async session => {
        old = session;
        await session.execute('begin');
        await session.execute('insert into t values(1)');
        assert.deepEqual((await session.execute('select * from t')).rows, [[1n]]);
        assert.deepEqual((await db.execute('select * from t')).rows, []);
        await session.execute('rollback');
        await assert.rejects(server.close(), /outside/);
        const first = session.execute('select 1');
        await assert.rejects(session.execute('select 2'), /previous/);
        await first;
      });
      await assert.rejects(old.execute('select 1'), /closed/);
      await assert.rejects(db.withSession(async session => {
        await session.execute('begin');
        await session.execute('insert into t values(2)');
        throw new Error('test failure');
      }), /test failure/);
      await db.withSession(async session => {
        await session.execute('begin');
        await session.execute('insert into t values(3)');
        await session.execute('commit');
      });
      assert.deepEqual((await db.execute('select * from t')).rows, [[3n]]);
      const { promise, resolve } = Promise.withResolvers();
      const leases = Array.from({ length: 8 }, () => db.withSession(() => promise));
      try { await assert.rejects(db.withSession(() => 0), /session limit/); }
      finally { resolve(); await Promise.all(leases); }
    } finally { await server.close(); }
  });

  check('a continuation preserves its caller context and cannot close its own lease', async t => {
    const server = await createServer({ path: await directory(t), engine });
    const db = await server.createDatabase('default');
    const ready = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const lease = db.withSession(session => {
      ready.resolve(session);
      return resume.promise;
    });
    const session = await ready.promise;
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const context = new AsyncLocalStorage();
    try {
      await context.run('second', () => session.runScoped(async () => {
        await assert.rejects(server.close(), /outside/);
        assert.equal(context.getStore(), 'second');
      }));
      const stopping = server.close();
      assert.throws(() => session.runScoped(() => {}), /closed/);
      resume.resolve();
      await stopping;
      assert.throws(() => session.runScoped(() => {}), /closed/);
    } finally {
      resume.resolve();
      await lease;
      await server.close();
    }
  });

  check('close drains accepted work and invalidates handles across restarts', async t => {
    const path = await directory(t);
    const server = await createServer({ path, engine });
    const db = await server.createDatabase('persist');
    const pending = db.execute('create table t(a)');
    const closed = server.close();
    assert.equal(closed, server.close());
    await assert.rejects(db.execute('select 1'), /closed/);
    await Promise.all([pending, closed]);
    const next = await createServer({ path, engine });
    try {
      await assert.rejects(db.execute('drop table t'), /closed/);
      assert.deepEqual((await next.database('persist').execute('select * from t')).rows, []);
    } finally { await next.close(); }
  });
}

test('optional timing separates database operations without disclosing query text or interfering with failures', async t => {
  const server = await createServer({ path: await directory(t), engine: 'sqlite' });
  const bus = channel('mosetta.sql.statement');
  const events = [];
  const receive = event => events.push(event);
  bus.subscribe(receive);
  try {
    const db = await server.createDatabase('private_name');
    assert.deepEqual((await db.execute('select ? as private_field', ['private_value'])).rows, [['private_value']]);
    await db.withSession(async tx => {
      await tx.execute('BEGIN IMMEDIATE');
      await tx.execute('COMMIT');
    });
    await assert.rejects(db.execute('select * from private_missing'));
    assert.deepEqual(events.map(e => e.kind), ['project', 'projectSession', 'projectCommit', 'project']);
    assert(events.every(e => e.ms >= 0 && Number.isFinite(e.ms)));
    assert.doesNotMatch(JSON.stringify(events), /private/);
  } finally {
    bus.unsubscribe(receive);
    await server.close();
  }
});

native('dispatches independent primary reads with fresh state and isolated errors', async t => {
  const server = await createServer({ path: await directory(t) });
  const bus = channel('mosetta.sql.statement');
  const counts = [];
  const listener = event => counts.push(event);
  try {
    const db = server.database('default');
    await db.execute('CREATE TABLE slots (id TEXT PRIMARY KEY, value TEXT)');
    await db.execute("INSERT INTO slots VALUES ('a','alice'),('b','bob')");
    const items = ['a', 'b', 'missing', 'a'].map(key => ({ sql: 'SELECT value FROM slots WHERE id = ?', key }));
    await server.database('project').withSession(async session => assert.equal(session.registryReads, undefined));
    let closed;
    await db.withSession(async session => {
      if (!session.registryReads) {
        assert.deepEqual((await session.execute(items[0].sql, ['a'])).rows, [['alice']]);
        return;
      }
      closed = session;
      for (const bad of [items.slice(1), [...items,items[0]], [...items.slice(1),{sql:'DELETE FROM slots',key:'a'}],
        [...items.slice(1),{sql:'SELECT ?; DELETE FROM slots',key:'x'}], [...items.slice(1),{sql:'SELECT ?',key:1}]]) {
        await assert.rejects(session.registryReads(bad), /Invalid registry/);
      }
      bus.subscribe(listener);
      const pending = session.registryReads(items);
      await assert.rejects(session.execute('SELECT 1'), /previous/);
      const out = await pending;
      bus.unsubscribe(listener);
      assert.equal(counts.length, 1);
      assert.deepEqual(Object.keys(counts[0]).sort(), ['kind', 'ms']);
      assert.equal(counts[0].kind, 'registryGroup');
      assert.deepEqual(out.map(x => x.rows), [[['alice']], [['bob']], [], [['alice']]]);
      assert.notEqual(out[0].rows, out[3].rows);
      await db.execute("DELETE FROM slots WHERE id = 'a'");
      const mixed = await session.registryReads([items[0], {sql:'SELECT * FROM missing_table WHERE id = ?',key:'bad'}, items[1], items[3]]);
      assert.deepEqual(mixed.map(x => x?.rows ?? null), [[], null, [['bob']], []]);
    });
    if (closed) await assert.rejects(closed.registryReads(items), /session closed/);
  } finally {
    bus.unsubscribe(listener);
    await server.close();
  }
});
