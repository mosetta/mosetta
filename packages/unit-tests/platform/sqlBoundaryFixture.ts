import { DatabaseSync } from 'node:sqlite';
import type { IDatabaseRpc, IDatabaseQuery } from '../../server-action/src/server/database';
import type { IProjectDatabaseNamespace } from '../../workerd/src/database';

type TValue = string | number | bigint | null | Uint8Array;
export function rpcOf(db: DatabaseSync): IDatabaseRpc {
  const query = (sql: string, values: readonly unknown[]): IDatabaseQuery => {
    const statement = db.prepare(sql);
    const columns = statement.columns().map((one) => one.name);
    if (columns.length) {
      const records = statement.all(...values as TValue[]);
      return { columns, rows: records.map((record) => columns.map((name) => record[name])), changes: 0, lastRowId: 0, rowsRead: records.length, rowsWritten: 0 };
    }
    const result = statement.run(...values as TValue[]);
    return { columns, rows: [], changes: Number(result.changes), lastRowId: Number(result.lastInsertRowid), rowsRead: 0, rowsWritten: Number(result.changes) };
  };
  return {
    query: (sql, values) => Promise.resolve(query(sql, values)),
    batch: (statements) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((one) => query(one.sql, one.params));
        db.exec('COMMIT'); return Promise.resolve(results);
      } catch (error) {
        db.exec('ROLLBACK'); throw error;
      }
    },
    migrate: (steps) => {
      db.exec('BEGIN');
      try {
        db.exec('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
        const done = new Set(db.prepare('SELECT name FROM _mosetta_migrations').all().map((one) => String(one.name)));
        const applied: string[] = [];
        for (const step of steps) if (!done.has(step.name)) {
          db.exec(step.sql); db.prepare('INSERT INTO _mosetta_migrations VALUES (?, ?)').run(step.name, 'fixture'); applied.push(step.name);
        }
        db.exec('COMMIT'); return Promise.resolve(applied);
      } catch (error) {
        db.exec('ROLLBACK'); throw error;
      }
    },
  };
}

export function namespaceOf(db: DatabaseSync, expected: string): IProjectDatabaseNamespace {
  return { idFromName: (name) => {
    if (name !== expected) throw new Error('Unexpected object name');
    return name;
  }, get: () => rpcOf(db) };
}
