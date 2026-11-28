import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { HostPlatformError, HostPlatformValidationError } from '../errors';

/** Raised when the primary registry database schema has not yet been migrated. */
export class RegistrySchemaNotReady extends HostPlatformError {
  constructor() {
    super({
      appErrorType: 'REGISTRY_SCHEMA_NOT_READY',
      message: 'The primary schema is not ready; an explicit operator migration is required.',
      status: 503,
      exposure: 'internal',
      retryable: true,
    });
  }
}

/** Explicit private operator port. Ordinary registry reads never call this function. */
export function applyRegistrySchema(database: Pick<IDatabaseRpc, 'migrate'>): Promise<string[]> {
  return database.migrate(REGISTRY_MIGRATIONS);
}

// Primitive readiness keys only (never store Promises across isolate request contexts).
const isolateSchemaReady = new WeakMap<object, Set<string>>();

export interface IIsolateSchemaCache {
  readonly ready: Set<string>;
  readonly key: string;
}

/** Returns a per-binding readiness set scoped by key without retaining Promises or RPC stubs. */
export function isolateSchemaCacheFor(binding: object, key: string): IIsolateSchemaCache {
  let set = isolateSchemaReady.get(binding);
  if (!set) {
    set = new Set();
    isolateSchemaReady.set(binding, set);
  }
  return { ready: set, key };
}

/** Open per operation; cache schema readiness per isolate binding/name, never retain an RPC reference or cross-request Promise. */
export function withSchemaReady(
  open: () => ISqlDatabase,
  required: readonly string[] = REGISTRY_MIGRATIONS.map((step) => step.name),
  isolateCache?: IIsolateSchemaCache,
): ISqlDatabase {
  let localCheck: Promise<void> | null = null;
  const verify = async (db: ISqlDatabase): Promise<void> => {
    try {
      const { results } = await db.prepare('SELECT name FROM _mosetta_migrations').all<{ name: string }>();
      const applied = new Set(results.map((one) => one.name));
      if (required.some((name) => !applied.has(name))) throw new RegistrySchemaNotReady();
    } catch {
      throw new RegistrySchemaNotReady();
    }
  };
  const ready = async (db: ISqlDatabase): Promise<ISqlDatabase> => {
    if (isolateCache?.ready.has(isolateCache.key)) return db;
    if (!localCheck) {
      const check = verify(db).then(() => {
        isolateCache?.ready.add(isolateCache.key);
      });
      localCheck = check;
      check.catch(() => {
        if (localCheck === check) localCheck = null;
      });
    }
    await localCheck;
    return db;
  };
  const statements = new WeakMap<ISqlStatement, { readonly sql: string; readonly params: readonly unknown[] }>();
  const statementOf = (sql: string, params: readonly unknown[]): ISqlStatement => {
    const statement: ISqlStatement = {
      bind: (...values) => statementOf(sql, values),
      first: async <T>() => (await ready(open())).prepare(sql).bind(...params).first<T>(),
      all: async <T>() => (await ready(open())).prepare(sql).bind(...params).all<T>(),
      run: async () => (await ready(open())).prepare(sql).bind(...params).run(),
    };
    statements.set(statement, { sql, params });
    return statement;
  };
  return {
    prepare: (sql) => statementOf(sql, []),
    batch: async (pending) => {
      const values = pending.map((statement) => {
        const value = statements.get(statement);
        if (!value) throw new HostPlatformValidationError('A primary batch must contain statements from this invocation.');
        return value;
      });
      const db = await ready(open());
      return db.batch(values.map(({ sql, params }) => db.prepare(sql).bind(...params)));
    },
  };
}

/** Portable ISqlDatabase -> IDatabaseRpc adapter (used by D1, libSQL, SQLite, and operator migrations). */
export function sqlDatabaseRpc(db: ISqlDatabase & { readonly exec?: (sql: string) => Promise<unknown> }): IDatabaseRpc {
  return {
    async query(sql, params) {
      const { results } = await db.prepare(sql).bind(...params).all<Record<string, unknown>>();
      const columns = results.length ? Object.keys(results[0]) : [];
      const rows = results.map((row) => columns.map((col) => row[col]));
      return { columns, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0 };
    },
    async batch(statements) {
      const results = await db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params)));
      return results.map((result) => ({
        columns: [],
        rows: [],
        changes: result.meta.changes ?? 0,
        lastRowId: 0,
        rowsRead: 0,
        rowsWritten: result.meta.changes ?? 0,
      }));
    },
    async migrate(migrations) {
      await db.prepare('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)').run();
      const { results } = await db.prepare('SELECT name FROM _mosetta_migrations').all<{ name: string }>();
      const done = new Set(results.map((row) => row.name));
      const applied: string[] = [];
      for (const step of migrations) {
        if (done.has(step.name)) continue;
        if (typeof db.exec === 'function') {
          await db.exec(step.sql);
          await db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)').bind(step.name, new Date().toISOString()).run();
        } else {
          const statements = step.sql.split(/;\s*(?=\n|$)/).map((part) => part.trim()).filter(Boolean);
          await db.batch([
            ...statements.map((statement) => db.prepare(statement)),
            db.prepare('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)').bind(step.name, new Date().toISOString()),
          ]);
        }
        applied.push(step.name);
      }
      return applied;
    },
  };
}
