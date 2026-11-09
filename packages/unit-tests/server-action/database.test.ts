// The project's database as an action sees it: the D1-shaped client built in the isolate over the
// two words of the stub the host grants — `query` and `batch` — and a client that says there is
// none where nothing was granted.
import { describe, expect, it } from 'vitest';
import { databaseOf, parameterOf } from '../../server-action/src/server/database';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement } from '../../server-action/src/server/database';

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

  it('without a grant every call says there is no database here', async () => {
    const db = databaseOf(undefined);
    expect(() => db.prepare('SELECT 1')).toThrow(/no database here/);
    await expect(db.batch([])).rejects.toThrow(/no database here/);
    await expect(db.exec('SELECT 1')).rejects.toThrow(/no database here/);
    await expect(db.migrate([])).rejects.toThrow(/no database here/);
    expect(() => databaseOf({ query: 1 }).prepare('SELECT 1'), 'a stub that lacks the words is none').toThrow(/no database here/);
  });
});
