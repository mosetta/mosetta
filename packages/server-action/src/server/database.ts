/**
 * @topic The project's database
 *
 * `DATABASE_TOKEN` gives `IDatabase`: a SQL database of the site's own, which the host keeps and
 * grants to the site's server actions — no connection string, no token, nothing to create. It is
 * shaped as Cloudflare D1's client, so code and ORM drivers written for D1 run on it unchanged:
 * `prepare(sql).bind(…).first() / all() / raw() / run()`, `batch([…])` in one transaction,
 * `exec(script)` for a schema. Parameters are `?` placeholders: `null`, numbers, strings,
 * booleans (kept as 1 and 0) and `ArrayBuffer`s. Where the host grants none, every call throws,
 * saying so.
 *
 * ![Separation between Primary Registry SQL, Per-Site App SQLite (DATABASE_TOKEN), and S3/Garage v2 object storage.](../../../content/docs-assets/data-content-storage.jpg "Data, Content & Storage Planes")
 */

/**
 * @example A counter kept in the site's database
 *
 * ```ts
 * @DiServerAction(tallyToken, { description: 'Counts a thing by name', tool: true })
 * class TallyAction extends ServerAction<{ name: string }, { count: number }> {
 *   constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
 *     super();
 *   }
 *
 *   authorize() {
 *     return true;
 *   }
 *
 *   createSchema({ builder }: ICreateSchema) {
 *     return builder.object({ name: builder.string().min(1) });
 *   }
 *
 *   async action({ input }: IServerActionPayload<{ name: string }>) {
 *     await this.db.exec('CREATE TABLE IF NOT EXISTS tally (name TEXT PRIMARY KEY, count INTEGER NOT NULL)');
 *     const row = await this.db.prepare('INSERT INTO tally (name, count) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET count = count + 1 RETURNING count')
 *       .bind(input.name).first<{ count: number }>();
 *     return { count: row?.count ?? 0 };
 *   }
 * }
 * ```
 */

import { Errors } from '@mosetta/core';
import { SingleDiToken } from '@mosetta/di';
import { ServerActionInvariantError } from '../errors';

/** a value a parameter or a cell may hold */
export type TDatabaseValue = string | number | boolean | null | ArrayBuffer;

/** what a statement did, as D1 tells it */
export interface IDatabaseMeta {
  /** rows the statement changed (0 for a read) */
  readonly changes: number;
  /** the rowid of the last row inserted */
  readonly last_row_id: number;
  readonly rows_read: number;
  readonly rows_written: number;
}

/** the answer to one statement, as the stub gives it: the columns, the rows as arrays, the counts */
export interface IDatabaseQuery {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly changes: number;
  readonly lastRowId: number;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** one statement with its parameters, as the stub takes it */
export interface IDatabaseStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** one step of a schema, by name — applied once, in order */
export interface IMigration {
  readonly name: string;
  readonly sql: string;
}

/** the words of the stub the host grants — the whole of what an isolate may say to its database */
export interface IDatabaseRpc {
  /** one statement (or a script of several without parameters — the last one's rows come back) */
  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery>;
  /** the statements in one transaction: all apply, or none */
  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]>;
  /** the schema's steps not applied yet, in order, in one transaction — the names of those applied now */
  migrate(migrations: readonly IMigration[]): Promise<string[]>;
}

/** a statement prepared, D1's way: parameters bound, then read or run */
export interface IPreparedStatement {
  bind(...values: TDatabaseValue[]): IPreparedStatement;
  /** the first row as an object, or null; with `column` — that column of it */
  first<T = Record<string, TDatabaseValue>>(): Promise<T | null>;
  first<T = TDatabaseValue>(column: string): Promise<T | null>;
  /** every row as an object */
  all<T = Record<string, TDatabaseValue>>(): Promise<{ results: T[]; success: true; meta: IDatabaseMeta }>;
  /** every row as an array; `columnNames` puts the column names first */
  raw<T = TDatabaseValue[]>(options?: { columnNames?: boolean }): Promise<T[]>;
  /** a statement run for its effect */
  run(): Promise<{ success: true; meta: IDatabaseMeta }>;
}

export interface IDatabase {
  prepare(sql: string): IPreparedStatement;
  /** the statements in one transaction: all apply, or none; an answer per statement, in order */
  batch<T = Record<string, TDatabaseValue>>(statements: IPreparedStatement[]): Promise<{ results: T[]; success: true; meta: IDatabaseMeta }[]>;
  /** a script of statements without parameters — a schema; the counts of the whole */
  exec(script: string): Promise<{ count: number; meta: IDatabaseMeta }>;
  /**
   * Beyond D1: the schema as steps by name, each applied once, in order, in one transaction — the
   * database remembers which it has. Answers the names applied this time.
   */
  migrate(migrations: readonly IMigration[]): Promise<{ applied: string[] }>;
}

export const DATABASE_TOKEN = new SingleDiToken<IDatabase>('@mosetta/server-action/database');

const NO_DATABASE = 'no database here: the host runs this module without one';

const unavailableDatabaseError = (): ServerActionInvariantError => new ServerActionInvariantError('DATABASE_UNAVAILABLE', NO_DATABASE, {
  status: 503,
  exposure: 'internal',
});

/** a parameter as the stub takes it: a boolean becomes 1 or 0 (SQLite has no booleans), undefined null */
export function parameterOf(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

const metaOf = (q: IDatabaseQuery): IDatabaseMeta => ({
  changes: q.changes,
  last_row_id: q.lastRowId,
  rows_read: q.rowsRead,
  rows_written: q.rowsWritten,
});

/** a row as an object, by the columns */
const objectOf = (columns: readonly string[], row: readonly unknown[]): Record<string, unknown> => Object.fromEntries(columns.map((name, i) => [name, row[i]]));

const asResult = <T>(q: IDatabaseQuery): { results: T[]; success: true; meta: IDatabaseMeta } => ({
  results: q.rows.map((row) => objectOf(q.columns, row) as T),
  success: true as const,
  meta: metaOf(q),
});

/** a statement bound to its parameters, sent through the stub when read or run */
class PreparedStatement implements IPreparedStatement {
  constructor(private readonly rpc: IDatabaseRpc, readonly sql: string, readonly params: readonly unknown[] = []) {}

  bind(...values: TDatabaseValue[]): IPreparedStatement {
    return new PreparedStatement(this.rpc, this.sql, values.map(parameterOf));
  }

  async first<T>(column?: string): Promise<T | null> {
    const q = await this.rpc.query(this.sql, this.params);
    const row = q.rows[0];
    if (!row) return null;
    if (column === undefined) return objectOf(q.columns, row) as T;
    const at = q.columns.indexOf(column);
    if (at < 0) {
      throw new ServerActionInvariantError(
        'DATABASE_COLUMN_NOT_FOUND',
        `no column "${column}" in the answer (columns: ${q.columns.join(', ') || 'none'})`,
        { status: 400, exposure: 'internal' },
      );
    }
    return row[at] as T;
  }

  async all<T>(): Promise<{ results: T[]; success: true; meta: IDatabaseMeta }> {
    return asResult<T>(await this.rpc.query(this.sql, this.params));
  }

  async raw<T>(options?: { columnNames?: boolean }): Promise<T[]> {
    const q = await this.rpc.query(this.sql, this.params);
    const rows = q.rows.map((row) => [...row] as unknown as T);
    return options?.columnNames ? [[...q.columns] as unknown as T, ...rows] : rows;
  }

  async run(): Promise<{ success: true; meta: IDatabaseMeta }> {
    const q = await this.rpc.query(this.sql, this.params);
    return { success: true as const, meta: metaOf(q) };
  }
}

/**
 * Completed migration keys memoized for the lifetime of an isolate per underlying `IDatabaseRpc`.
 * Only completed keys are shared across request-scoped `IDatabase` handles so in-flight I/O
 * promises are never shared across request contexts.
 */
const COMPLETED_MIGRATIONS = new WeakMap<object, Set<string>>();

function migrationCacheKey(migrations: readonly IMigration[]): string {
  return JSON.stringify(migrations.map((step) => step.name));
}

function recordCompletedMigration(rpc: object, key: string): void {
  let done = COMPLETED_MIGRATIONS.get(rpc);
  if (!done) {
    done = new Set();
    COMPLETED_MIGRATIONS.set(rpc, done);
  }
  done.add(key);
}

function createMemoizedMigrate(rpc: IDatabaseRpc): IDatabase['migrate'] {
  const inFlight = new Map<string, Promise<string[]>>();
  return async function migrate(migrations: readonly IMigration[]): Promise<{ applied: string[] }> {
    if (typeof rpc.migrate !== 'function') {
      throw new ServerActionInvariantError('DATABASE_MIGRATIONS_UNSUPPORTED', 'this host\'s database takes no migrations', {
        status: 501,
        exposure: 'internal',
      });
    }
    const key = migrationCacheKey(migrations);
    if (COMPLETED_MIGRATIONS.get(rpc)?.has(key)) return { applied: [] };
    const pending = inFlight.get(key);
    if (pending) {
      await pending;
      return { applied: [] };
    }
    const tracked = Promise.resolve().then(() => rpc.migrate(migrations)).then(
      (applied) => {
        recordCompletedMigration(rpc, key);
        if (inFlight.get(key) === tracked) inFlight.delete(key);
        return applied;
      },
      (caught: unknown) => {
        if (inFlight.get(key) === tracked) inFlight.delete(key);
        throw Errors.toError(caught);
      },
    );
    inFlight.set(key, tracked);
    return { applied: await tracked };
  };
}

/** the D1-shaped client over the stub the host granted — or, without one, a client that says so */
export function databaseOf(binding: unknown): IDatabase {
  const rpc = binding as IDatabaseRpc | null | undefined;
  if (typeof rpc?.query !== 'function' || typeof rpc.batch !== 'function') {
    const refuse = (): never => {
      throw unavailableDatabaseError();
    };
    return {
      prepare: refuse,
      batch: () => Promise.reject(unavailableDatabaseError()),
      exec: () => Promise.reject(unavailableDatabaseError()),
      migrate: () => Promise.reject(unavailableDatabaseError()),
    };
  }
  return {
    prepare: (sql) => new PreparedStatement(rpc, sql),
    migrate: createMemoizedMigrate(rpc),
    async batch<T>(statements: IPreparedStatement[]) {
      const asked = statements.map((s) => {
        if (!(s instanceof PreparedStatement)) {
          throw new ServerActionInvariantError('DATABASE_INVALID_STATEMENT', 'batch takes statements made by this database\'s prepare()', {
            status: 400,
            exposure: 'internal',
          });
        }
        return { sql: s.sql, params: s.params };
      });
      return (await rpc.batch(asked)).map((q) => asResult<T>(q));
    },
    async exec(script) {
      const q = await rpc.query(script, []);
      const count = script.split(';').filter((part) => part.trim().length > 0).length;
      return { count, meta: metaOf(q) };
    },
  };
}
