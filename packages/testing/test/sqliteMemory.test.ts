import { expect, it } from 'vitest';
import { createMemoryDatabase, splitSqlScript } from '../src/sqliteMemory';

it('applies whole trigger bodies once and reports direct writes separately from RETURNING', async () => {
  using db = createMemoryDatabase();
  const schema = {
    name: 'schema',
    sql: `
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);
      CREATE TABLE [log;] (v TEXT);
      -- The semicolon in the label is data.
      CREATE TRIGGER record_insert AFTER INSERT ON items BEGIN
        INSERT INTO [log;] VALUES (CASE WHEN NEW.id = 1 THEN 'first;item' ELSE NEW.label END);
        INSERT INTO [log;] VALUES ('done');
      END;
      /* ; */
    `,
  };
  expect(splitSqlScript(schema.sql)).toHaveLength(3);
  expect(await db.migrate([schema, schema])).toEqual(['schema']);
  expect(await db.migrate([schema])).toEqual([]);
  expect(await db.query('INSERT INTO items(label) VALUES (?)', ['a'])).toEqual({
    columns: [], rows: [], changes: 1, lastRowId: 1, rowsRead: 0, rowsWritten: 1,
  });
  expect(await db.query('INSERT INTO items(label) VALUES (?) RETURNING id', ['b'])).toEqual({
    columns: ['id'], rows: [[2]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0,
  });
  expect(db.raw.prepare('SELECT v FROM [log;] ORDER BY rowid').all()).toEqual([
    { v: 'first;item' }, { v: 'done' }, { v: 'b' }, { v: 'done' },
  ]);
});

it('rolls back both migration history and schema on failure and permits a retry', async () => {
  using db = createMemoryDatabase();
  const create = { name: 'create', sql: 'CREATE TABLE entries (id INTEGER PRIMARY KEY)' };
  const seed = { name: 'seed', sql: 'INSERT INTO entries VALUES (1)' };
  await expect(db.migrate([create, { ...seed, sql: seed.sql + '; ' + seed.sql }])).rejects.toThrow(/UNIQUE/);
  expect((await db.query('SELECT name FROM sqlite_schema')).rows).toEqual([]);
  expect(await db.migrate([create, seed])).toEqual(['create', 'seed']);
  expect((await db.query('SELECT id FROM entries')).rows).toEqual([[1]]);
});

it('binds scalars and byte ranges and preserves positional columns and testing error codes', async () => {
  using db = createMemoryDatabase();
  const bytes = new Uint8Array([5, 6, 7]);
  const result = await db.query(
    'SELECT ? AS v, ? AS v, ?, ?, ?, ?, ?, hex(?), hex(?), typeof(?)',
    [true, false, 1.5, 42n, 'text', null, undefined, bytes.buffer, new DataView(bytes.buffer, 1, 1), new Uint8Array()],
  );
  expect(result.rows).toEqual([[1, 0, 1.5, 42, 'text', null, null, '050607', '06', 'blob']]);
  await expect(db.query('SELECT ?', [{}])).rejects.toMatchObject({ appErrorType: 'TESTING_SQLITE_PARAM' });
  await expect(db.query('SELECT * FROM missing')).rejects.toThrow(/no such table/);
});

it('disposes once and rejects operations after closing either handle', async () => {
  for (const rawFirst of [false, true]) {
    const db = createMemoryDatabase();
    if (rawFirst) db.raw.close();
    db.close();
    db[Symbol.dispose]();
    expect(db.raw.isOpen).toBe(false);
    const disposed = { appErrorType: 'TESTING_DISPOSED' };
    await expect(db.query('SELECT 1')).rejects.toMatchObject(disposed);
    await expect(db.batch([])).rejects.toMatchObject(disposed);
    await expect(db.migrate([])).rejects.toMatchObject(disposed);
  }
});
