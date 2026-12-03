import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { HranaSqlDatabase, SqlMigrationRunner } from '../src/index';
import { NodeSqliteDatabase } from '../src/nodeSqliteDatabase';
import type { ISqlDatabase } from '../src/types';

async function exercise(first: ISqlDatabase, second: ISqlDatabase): Promise<void> {
  const steps = [{ name: 'first', sql: 'CREATE TABLE names (name TEXT PRIMARY KEY)' }, { name: 'seed', sql: 'INSERT INTO names VALUES (\'one\')' }];
  const applied = await Promise.all([SqlMigrationRunner.apply(first, steps), SqlMigrationRunner.apply(second, steps)]);
  expect(applied.flat().sort()).toEqual(['first', 'seed']);
  expect(await first.prepare('SELECT name FROM names').all()).toEqual({ results: [{ name: 'one' }] });
  await expect(SqlMigrationRunner.apply(first, [
    { name: 'temporary', sql: 'CREATE TABLE transient_items(id INTEGER)' },
    { name: 'failed', sql: 'INSERT INTO missing_table (id) VALUES (1)' },
  ])).rejects.toMatchObject({ migrationName: 'failed' });
  expect(await second.prepare('SELECT name FROM sqlite_master WHERE name = ?').bind('transient_items').first()).toBeNull();
  expect(await second.prepare('SELECT name FROM _mosetta_migrations ORDER BY name').all()).toEqual({ results: [{ name: 'first' }, { name: 'seed' }] });
}

it('serializes competing migrations from separate file-backed SQLite connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-migrations-'));
  const first = new NodeSqliteDatabase(join(dir, 'test.sqlite'));
  const second = new NodeSqliteDatabase(join(dir, 'test.sqlite'));
  try {
    await exercise(first, second);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const url = process.env.MOSETTA_TEST_HRANA_URL;
it.skipIf(!url)('serializes competing migrations on a disposable local sqld v2 endpoint', async () => {
  expect(new URL(url!).hostname).toBe('127.0.0.1');
  await exercise(new HranaSqlDatabase({ url: url! }), new HranaSqlDatabase({ url: url! }));
});
