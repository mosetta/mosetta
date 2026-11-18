// The registry's database for tests: a REAL SQLite (node:sqlite) with the real migrations — D1 is
// SQLite, so this runs the very statements production runs — behind the D1-shaped API the adapters
// expect (`batch` = one transaction).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';

const here = path.dirname(fileURLToPath(import.meta.url));
export const migrations = path.join(here, '..', '..', 'tenancy', 'migrations');

type TValue = string | number | bigint | null | Uint8Array;

export function d1Like(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: TValue[] = []): ISqlStatement & { runSync(): { meta: { changes: number } } } => ({
    bind: (...next: unknown[]) => statement(sql, next as TValue[]),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
    runSync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: (statements) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => (s as ReturnType<typeof statement>).runSync());
        db.exec('COMMIT');
        return Promise.resolve(results);
      } catch (e) {
        db.exec('ROLLBACK');
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
}

const steps = (): string[] => fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort();

/** a database with the schema's steps applied — all of them, or those before `until` */
export function migrated(until?: string): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of steps()) {
    if (until && file >= until) break;
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
    db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)')
      .run(file.replace(/\.sql$/, ''), '2026-11-17T00:00:00Z');
  }
  return db;
}
