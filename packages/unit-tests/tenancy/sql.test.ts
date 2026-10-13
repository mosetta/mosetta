// The SQL adapter against a REAL SQLite (node:sqlite) with the real migrations — D1 is SQLite,
// so this runs the very statements production runs. The wrapper below gives node:sqlite the
// D1-shaped API the adapter expects (`batch` = one transaction).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { SqlAccess, SqlRegistry } from '../../tenancy/src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import { describeAccessContract } from './accessContract';
import { describeRegistryContract, steppingClock } from './registryContract';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.join(here, '..', '..', 'tenancy', 'migrations');

type TValue = string | number | bigint | null | Uint8Array;

function d1Like(db: DatabaseSync): ISqlDatabase {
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

function migrated(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  return db;
}

describeRegistryContract('SqlRegistry over SQLite', () => new SqlRegistry(d1Like(migrated()), steppingClock()));
describeAccessContract('SqlAccess over SQLite', () => new SqlAccess(d1Like(migrated()), steppingClock()));
