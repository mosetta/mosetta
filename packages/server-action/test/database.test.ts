// The project's database as an action sees it: the D1-shaped client built in the isolate over the
// two words of the stub the host grants — `query` and `batch` — and a client that says there is
// none where nothing was granted.
import { describe, expect, it } from 'vitest';
import { databaseOf, parameterOf } from '../src/server/database';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement } from '../src/server/database';

const answer = (columns: string[], rows: unknown[][], counts: Partial<IDatabaseQuery> = {}): IDatabaseQuery => ({ columns, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0, ...counts });

/** a stub that records what it was asked and answers from a script */
function stub(answers: IDatabaseQuery[]) {
  const asked: { sql: string; params: readonly unknown[] }[] = [];
  const batched: (readonly IDatabaseStatement[])[] = [];
  const rpc: IDatabaseRpc = {
    query: (sql, params) => {
      asked.push({ sql, params });
      return Promise.resolve(answers.shift() ?? answer([], []));
    },
    batch: (statements) => {
      batched.push(statements);
      return Promise.resolve(statements.map(() => answers.shift() ?? answer([], [])));
    },
    migrate: () => Promise.resolve([]),
  };
  return { rpc, asked, batched };
}

describe('the database client', () => {
  it('binds parameters as SQLite takes them and reads rows as objects, a column, or arrays', async () => {
    const { rpc, asked } = stub([
      answer(['id', 'name', 'paid'], [[1, 'ann', 1], [2, 'bob', 0]]),
      answer(['id', 'name', 'paid'], [[1, 'ann', 1], [2, 'bob', 0]]),
      answer(['n'], [[2]]),
      answer(['id', 'name'], [[1, 'ann']]),
      answer([], []),
    ]);
    const db = databaseOf(rpc);
    const listed = await db.prepare('SELECT id, name, paid FROM people WHERE paid = ? AND gone = ?').bind(true, undefined as unknown as null).all<{ id: number; name: string; paid: number }>();
    expect(asked[0], 'a boolean is 1 or 0, undefined is null').toEqual({ sql: 'SELECT id, name, paid FROM people WHERE paid = ? AND gone = ?', params: [1, null] });
    expect(listed.results).toEqual([{ id: 1, name: 'ann', paid: 1 }, { id: 2, name: 'bob', paid: 0 }]);
    expect(listed.success).toBe(true);
    expect(listed.meta).toEqual({ changes: 0, last_row_id: 0, rows_read: 2, rows_written: 0 });
    expect(await db.prepare('SELECT …').first(), 'the first row as an object').toEqual({ id: 1, name: 'ann', paid: 1 });
    expect(await db.prepare('SELECT count(*) AS n …').first<number>('n'), 'one column of it').toBe(2);
    expect(await db.prepare('SELECT …').raw({ columnNames: true }), 'arrays, the names first').toEqual([['id', 'name'], [1, 'ann']]);
    expect(await db.prepare('SELECT … WHERE 0').first(), 'no row: null').toBeNull();
    expect(parameterOf(false)).toBe(0);
  });

  it('run tells what was changed; a missing column is an error, not undefined', async () => {
    const { rpc } = stub([answer([], [], { changes: 1, lastRowId: 7, rowsWritten: 1 }), answer(['a'], [[1]])]);
    const db = databaseOf(rpc);
    expect(await db.prepare('INSERT …').bind('x').run()).toEqual({ success: true, meta: { changes: 1, last_row_id: 7, rows_read: 0, rows_written: 1 } });
    await expect(db.prepare('SELECT a').first('b')).rejects.toThrow(/no column "b" in the answer \(columns: a\)/);
  });

  it('batch sends the statements with their parameters as one, and takes only this database\'s', async () => {
    const { rpc, batched } = stub([answer([], [], { changes: 1 }), answer(['n'], [[3]])]);
    const db = databaseOf(rpc);
    const results = await db.batch<{ n: number }>([db.prepare('INSERT INTO t VALUES (?)').bind(1), db.prepare('SELECT count(*) AS n FROM t')]);
    expect(batched).toEqual([[{ sql: 'INSERT INTO t VALUES (?)', params: [1] }, { sql: 'SELECT count(*) AS n FROM t', params: [] }]]);
    expect(results.map((r) => r.results)).toEqual([[], [{ n: 3 }]]);
    expect(results[0].meta.changes).toBe(1);
    const foreign = { bind: () => foreign, first: () => Promise.resolve(null), all: () => Promise.resolve({ results: [], success: true as const, meta: { changes: 0, last_row_id: 0, rows_read: 0, rows_written: 0 } }), raw: () => Promise.resolve([]), run: () => Promise.resolve({ success: true as const, meta: { changes: 0, last_row_id: 0, rows_read: 0, rows_written: 0 } }) };
    await expect(db.batch([foreign])).rejects.toThrow(/made by this database's prepare/);
  });

  it('exec runs a script without parameters and counts its statements', async () => {
    const { rpc, asked } = stub([answer([], [], { rowsWritten: 2 })]);
    const done = await databaseOf(rpc).exec('CREATE TABLE a (x);\nCREATE TABLE b (y);\n');
    expect(asked[0].params).toEqual([]);
    expect(done).toEqual({ count: 2, meta: { changes: 0, last_row_id: 0, rows_read: 0, rows_written: 2 } });
  });

  it('migrate hands the schema\'s steps to the database and tells which were applied now', async () => {
    const migrated: unknown[] = [];
    const rpc: IDatabaseRpc = {
      query: () => Promise.resolve(answer([], [])),
      batch: () => Promise.resolve([]),
      migrate: (steps) => {
        migrated.push(steps);
        return Promise.resolve(['0002_more']);
      },
    };
    const steps = [{ name: '0001_init', sql: 'CREATE TABLE a (x)' }, { name: '0002_more', sql: 'CREATE TABLE b (y)' }];
    expect(await databaseOf(rpc).migrate(steps)).toEqual({ applied: ['0002_more'] });
    expect(migrated).toEqual([steps]);
    const older = { query: rpc.query, batch: rpc.batch } as unknown as IDatabaseRpc;
    await expect(databaseOf(older).migrate(steps), 'a stub without the word').rejects.toThrow(/takes no migrations/);
  });

  it('migrate memoizes completed migration sets per database instance and across request handles', async () => {
    let calls = 0;
    const rpc: IDatabaseRpc = {
      query: () => Promise.resolve(answer([], [])),
      batch: () => Promise.resolve([]),
      migrate: (steps) => {
        calls += 1;
        return Promise.resolve(steps.map((s) => s.name));
      },
    };
    const stepsV1 = [{ name: '0001_init', sql: 'CREATE TABLE a (x)' }];
    const stepsV2 = [...stepsV1, { name: '0002_more', sql: 'CREATE TABLE b (y)' }];
    const db = databaseOf(rpc);

    // Concurrent calls on the same db handle deduplicate into one RPC call
    const [first, concurrent] = await Promise.all([db.migrate(stepsV1), db.migrate(stepsV1)]);
    expect(first).toEqual({ applied: ['0001_init'] });
    expect(concurrent).toEqual({ applied: [] });
    expect(calls).toBe(1);

    // Sequential repeat on the same handle and on a fresh request handle over the same binding
    expect(await db.migrate(stepsV1)).toEqual({ applied: [] });
    expect(await databaseOf(rpc).migrate(stepsV1)).toEqual({ applied: [] });
    expect(calls).toBe(1);

    // Adding a new migration name uses a distinct cache key and runs rpc.migrate again
    expect(await db.migrate(stepsV2)).toEqual({ applied: ['0001_init', '0002_more'] });
    expect(calls).toBe(2);
    expect(await db.migrate(stepsV2)).toEqual({ applied: [] });
    expect(calls).toBe(2);
  });

  it('migrate evicts failed attempts so subsequent calls retry', async () => {
    let attempts = 0;
    const rpc: IDatabaseRpc = {
      query: () => Promise.resolve(answer([], [])),
      batch: () => Promise.resolve([]),
      migrate: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error('transient sqlite lock'));
        return Promise.resolve(['0001_init']);
      },
    };
    const steps = [{ name: '0001_init', sql: 'CREATE TABLE a (x)' }];
    const db = databaseOf(rpc);

    await expect(db.migrate(steps)).rejects.toThrow(/transient sqlite lock/);
    expect(attempts).toBe(1);

    // Retry succeeds and is then memoized
    expect(await db.migrate(steps)).toEqual({ applied: ['0001_init'] });
    expect(attempts).toBe(2);
    expect(await db.migrate(steps)).toEqual({ applied: [] });
    expect(attempts).toBe(2);
  });

  it('migrate does not share cache between distinct database instances', async () => {
    let callsA = 0;
    let callsB = 0;
    const makeRpc = (onCall: () => void): IDatabaseRpc => ({
      query: () => Promise.resolve(answer([], [])),
      batch: () => Promise.resolve([]),
      migrate: (steps) => {
        onCall();
        return Promise.resolve(steps.map((s) => s.name));
      },
    });
    const steps = [{ name: '0001_init', sql: 'CREATE TABLE a (x)' }];
    const dbA = databaseOf(makeRpc(() => {
      callsA += 1;
    }));
    const dbB = databaseOf(makeRpc(() => {
      callsB += 1;
    }));

    expect(await dbA.migrate(steps)).toEqual({ applied: ['0001_init'] });
    expect(await dbB.migrate(steps)).toEqual({ applied: ['0001_init'] });
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);

    expect(await dbA.migrate(steps)).toEqual({ applied: [] });
    expect(await dbB.migrate(steps)).toEqual({ applied: [] });
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
  });

  it('without a grant every call says there is no database here', async () => {
    const db = databaseOf(undefined);
    expect(() => db.prepare('SELECT 1')).toThrow(/no database here/);
    await expect(db.batch([])).rejects.toThrow(/no database here/);
    await expect(db.exec('SELECT 1')).rejects.toThrow(/no database here/);
    await expect(db.migrate([])).rejects.toThrow(/no database here/);
    expect(() => databaseOf({ query: 1 }).prepare('SELECT 1'), 'a stub that lacks the words is none').toThrow(/no database here/);
  });
});
