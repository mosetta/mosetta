import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { DevProjectDatabase } from '../../workerd/src/devProjectDatabase';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
});
function sqlite() {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('PRAGMA foreign_keys=ON');
  const storage = {
    sql: { databaseSize: 0, exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      let records: Record<string, unknown>[] = []; let written = 0;
      if (!bindings.length && query.includes(';')) db.exec(query);
      else {
        const statement = db.prepare(query);
        if (statement.columns().length) records = statement.all(...bindings as SQLInputValue[]);
        else written = Number(statement.run(...bindings as SQLInputValue[]).changes);
      }
      const typed = records as T[];
      return { columnNames: Object.keys(records[0] ?? {}), rowsRead: records.length, rowsWritten: written,
        toArray: () => typed, one: () => {
          if (typed.length !== 1) throw new Error('Expected one row'); return typed[0];
        },
        raw: function* <R = unknown[]>() {
          for (const row of records) yield Object.values(row) as R;
        } };
    } },
    transactionSync<T>(run: () => T): T {
      db.exec('BEGIN');
      try {
        const result = run(); db.exec('COMMIT'); return result;
      } catch (error) {
        db.exec('ROLLBACK'); throw error;
      }
    },
  };
  return { db, storage };
}
describe('local app SQL conservation gate', () => {
  it('retains the existing business namespace and its rows when no internal history exists', async () => {
    const f = sqlite(); const ctx = { storage: f.storage };
    const app = new DevProjectDatabase(ctx, {});
    await app.query('CREATE TABLE user_records(id INTEGER PRIMARY KEY, value TEXT)', []);
    await app.query('INSERT INTO user_records VALUES(1,?)', ['Conserved business row']);
    const reopened = new DevProjectDatabase(ctx, {});
    expect((await reopened.query('SELECT value FROM user_records', [])).rows).toEqual([['Conserved business row']]);
  });
  it('denies every module SQL operation on a mixed legacy file before user SQL runs and preserves all rows', () => {
    const f = sqlite(); f.db.exec('CREATE TABLE user_records(value TEXT); INSERT INTO user_records VALUES(\'business\'); CREATE TABLE editor_resources(value TEXT); INSERT INTO editor_resources VALUES(\'private legacy\');');
    const app = new DevProjectDatabase({ storage: f.storage }, {});
    expect(() => app.query('SELECT * FROM editor_resources', [])).toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
    expect(() => app.query('DROP TABLE editor_resources', [])).toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
    expect(() => app.batch([{ sql: 'DROP TABLE editor_resources', params: [] }])).toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
    expect(() => app.migrate([{ name: 'fake', sql: 'DROP TABLE editor_resources' }])).toThrow('LOCAL_DATABASE_INVENTORY_REQUIRED');
    expect(f.db.prepare('SELECT value FROM user_records').get()!.value).toBe('business');
    expect(f.db.prepare('SELECT value FROM editor_resources').get()!.value).toBe('private legacy');
  });
});
