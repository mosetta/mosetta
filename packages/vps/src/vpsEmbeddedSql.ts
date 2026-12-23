import { AsyncLocalStorage } from 'node:async_hooks';
import { SqlBrowserSessionStore } from '@mosetta/auth-service';
import { SqlIdentitySessions, SqlProjectRoleStore, SqlRegistry } from '@mosetta/tenancy';
import { VpsRegistryLookups } from './vpsRegistryLookups';
import { Errors } from '@mosetta/core';
import {
  EMPTY_DATABASE_QUERY, HranaValueCodec, SqliteValidationError, SqlMigrationRunner, SqlScriptSplitter,
} from '@mosetta/sqlite-http';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/sqlite-http';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { VpsStorageError } from './errors';
import { VpsMutableObjects } from './vpsMutableObjects';
import { VpsPermissionIndexes } from './vpsPermissionIndexes';
import { VpsGuardLease } from './vpsGuardLease';
import { READ_LIMIT, VpsSqlSessions } from './vpsSqlSessions';

const HOST_READS = new Map([...SqlRegistry.lookupStatements, SqlBrowserSessionStore.lookupStatement].map(sql => [sql, 1]));
HOST_READS.set(VpsMutableObjects.manifestLookup, 6);
HOST_READS.set(VpsPermissionIndexes.matchStatement, 1);

type TValue = null | string | number | bigint | Uint8Array;

interface IResult {
  readonly columns: string[];
  readonly rows: TValue[][];
  readonly affected: bigint;
  readonly lastInsertId: bigint | null;
}

interface ISession {
  execute(sql: string, args?: readonly TValue[]): Promise<IResult>;
}

interface IHandle extends ISession {
  withSession<T>(callback: (session: ISession) => Promise<T>): Promise<T>;
}

/** Subset of @mosetta/sql owned by the Node host. Never expose the server to user code. */
export interface IVpsEmbeddedSql {
  readonly role: 'primary' | 'replica';
  database(name: string, options?: { consistency: 'primary' }): IHandle;
}

function bind(value: unknown): TValue {
  if (value == null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)
    && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
  const bytes = HranaValueCodec.toBinaryBytes(value);
  if (bytes && bytes.buffer instanceof ArrayBuffer) return new Uint8Array(bytes);
  throw new SqliteValidationError('Unsupported SQL parameter. Use bigint for large integers.', { field: 'params' });
}

function result(raw: IResult): IDatabaseQuery {
  // The portable database contract, including Hrana, returns JS numbers for SQLite integers.
  const rows = raw.rows.map(row => row.map(value => {
    if (typeof value === 'bigint') return Number(value);
    return value instanceof Uint8Array ? new Uint8Array(value) : value;
  }));
  const changes = Number(raw.affected);
  return {
    columns: raw.columns, rows, changes, lastRowId: Number(raw.lastInsertId ?? 0),
    rowsRead: rows.length, rowsWritten: changes,
  };
}

class EmbeddedStatement implements ISqlStatement {
  constructor(
    readonly owner: Pick<VpsEmbeddedRpc, 'single'>,
    readonly sql: string,
    readonly params: readonly TValue[] = [],
  ) {}

  bind(...values: unknown[]): ISqlStatement {
    return new EmbeddedStatement(this.owner, this.sql, values.map(bind));
  }

  async first<T>(): Promise<T | null> {
    const { rows, columns } = await this.owner.single(this.sql, this.params);
    return rows.length ? HranaValueCodec.rowToObject<T>(columns, rows[0]) : null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    const { rows, columns } = await this.owner.single(this.sql, this.params);
    return { results: rows.map(row => HranaValueCodec.rowToObject<T>(columns, row)) };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const { changes } = await this.owner.single(this.sql, this.params);
    return { meta: { changes } };
  }
}

const transactionControl = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:BEGIN|END|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

function batchItem({ sql, params }: IDatabaseStatement) {
  const commands = SqlScriptSplitter.split(sql);
  if (commands.length !== 1 || transactionControl.test(commands[0])) {
    throw new SqliteValidationError('Each batch item must contain one statement without transaction control');
  }
  return { sql: commands[0], args: params.map(bind) };
}

// The native session accepts one statement at a time. Queue siblings started by Promise.all,
// and drain them before releasing the slot even when one of them rejects. Never BEGIN a
// transaction here: every follow-up guard must see the most recent committed registry state.
async function useRegistryConnection<T>(session: ISession, work: (db: ISqlDatabase) => Promise<T>): Promise<T> {
  let tail = Promise.resolve();
  let open = true;
  const owner = {
    single(sql: string, params: readonly TValue[]) {
      if (!open) return Promise.reject(new VpsStorageError('Registry connection closed'));
      const next = tail.then(() => session.execute(sql, params));
      tail = next.then(() => undefined, () => undefined);
      return next.then(result);
    },
  };
  try {
    return await work({
      prepare: sql => new EmbeddedStatement(owner, sql),
      batch: () => Promise.reject(new VpsStorageError('Unexpected transaction during resource read')),
    });
  } finally {
    open = false;
    await tail;
  }
}

interface IRegistryReads {
  readonly pool: VpsRegistryLookups<IResult>;
  readonly guard: (sql: string, params: readonly TValue[]) => Promise<IResult>;
}

// Authentication calls use independent autocommit statements. A slow role
// expansion must not block the ordered queue of browser and project lookups.
function authorizationRead(sql: string, params: readonly TValue[]): boolean {
  if (sql === SqlRegistry.userStatement || sql === SqlIdentitySessions.sessionStatement) {
    return params.length === 1 && typeof params[0] === 'string';
  }
  if (params.length !== 2 || typeof params[1] !== 'string') return false;
  if (sql === SqlIdentitySessions.familyStatement) return params[0] === null || typeof params[0] === 'string';
  return sql === SqlProjectRoleStore.snapshotStatement && typeof params[0] === 'string';
}

class VpsEmbeddedRpc implements IDatabaseRpc {
  readonly database: ISqlDatabase = {
    prepare: sql => new EmbeddedStatement(this, sql),
    batch: async statements => {
      const items = statements.map(stmt => {
        if (!(stmt instanceof EmbeddedStatement) || stmt.owner !== this) {
          throw new SqliteValidationError('Expected statements from this database', { field: 'statements' });
        }
        return stmt;
      });
      const queries = await this.batch(items);
      return queries.map(({ changes }) => ({ meta: { changes } }));
    },
  };

  constructor(
    private readonly handle: IHandle,
    private readonly schedule: <T>(operation: () => Promise<T>) => Promise<T>,
    private readonly registryReads?: () => IRegistryReads | undefined,
  ) {}

  async single(sql: string, params: readonly TValue[]): Promise<IDatabaseQuery> {
    // The pinned libSQL build sets SQLITE_DEFAULT_FOREIGN_KEYS=1. A standalone
    // PRAGMA would use another connection and would force a primary RPC on replicas.
    const reads = this.registryReads?.();
    if (reads && (authorizationRead(sql, params) || VpsGuardLease.isConditionalIndexRead(sql, params))) {
      return result(await reads.guard(sql, params));
    }
    const pool = reads?.pool;
    if (pool && HOST_READS.get(sql) === params.length && params.every(value => typeof value === 'string')) {
      const kind = sql === SqlBrowserSessionStore.lookupStatement ? 'browser'
        : sql === VpsPermissionIndexes.matchStatement ? 'permission'
          : sql === VpsMutableObjects.manifestLookup ? 'manifest' : 'project';
      return result(await pool.execute(sql, params, kind));
    }
    return result(await this.handle.execute(sql, params));
  }

  async query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    if (params.length) return result(await this.handle.execute(sql, params.map(bind)));
    const commands = SqlScriptSplitter.split(sql);
    if (!commands.length) return EMPTY_DATABASE_QUERY;
    if (commands.length === 1) return this.single(commands[0], []);
    // A script can manage its own transaction. Session release rolls back any
    // unfinished transaction and discards temporary tables and connection PRAGMAs.
    return this.schedule(() => this.handle.withSession(async session => {
      let last: IResult;
      for (const command of commands) last = await session.execute(command);
      return result(last!);
    }));
  }

  async batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    if (!statements.length) return [];
    const items = statements.map(batchItem);
    return this.schedule(() => this.handle.withSession(async session => {
      await session.execute('BEGIN IMMEDIATE');
      const queries: IDatabaseQuery[] = [];
      try {
        for (const item of items) {
          queries.push(result(await session.execute(item.sql, item.args)));
        }
        await session.execute('COMMIT');
        return queries;
      } catch (caught) {
        // A failed commit may already have rolled back or lost its reply. Never replay a write.
        try {
          await session.execute('ROLLBACK');
        } catch {
          // safe: the session is discarded on exit. Preserve the original SQL error.
        }
        const error = Errors.toError(caught);
        if (queries.length < items.length) Object.assign(error, { statementIndex: queries.length });
        throw error;
      }
    }));
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return SqlMigrationRunner.apply(this.database, migrations);
  }
}

export class VpsEmbeddedSql {
  private readonly sessions = new VpsSqlSessions();

  // Never queue a second read slot while holding a guard. Nested trusted
  // lookups use their independent handle without borrowing any state.
  private readonly inGuard = new AsyncLocalStorage<boolean>();

  private readonly guards = new Map<number, VpsGuardLease>();

  private readonly registryReads?: IRegistryReads;

  constructor(private readonly server: IVpsEmbeddedSql) {
    if (server.role === 'primary') {
      const pool = new VpsRegistryLookups<IResult>(run => this.independent(undefined, () => (
        server.database('default', { consistency: 'primary' }).withSession(session => (
          run((sql, params) => session.execute(sql, params))
        ))
      )), () => !this.sessions.readCapacityReached);
      this.registryReads = { pool, guard: (sql, params) => this.lease(session => session.execute(sql, params)) };
    }
  }

  open(name: string, primary = false): VpsEmbeddedRpc {
    const handle = primary ? this.server.database(name, { consistency: 'primary' }) : this.server.database(name);
    return new VpsEmbeddedRpc(handle, operation => this.independent(name, operation),
      name === 'default' ? () => this.inGuard.getStore() ? undefined : this.registryReads : undefined);
  }

  private independent<T>(name: string | undefined, work: () => Promise<T>): Promise<T> {
    return this.sessions.run(name, async slot => {
      const previous = this.guards.get(slot);
      if (previous) await previous.close();
      return work();
    });
  }

  /** Exclusive per phase, never a snapshot or a transaction across guards. */
  withResourceDatabase<T>(fallback: ISqlDatabase, work: (db: ISqlDatabase) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.server.role !== 'primary') return work(fallback);
    return this.lease(session => useRegistryConnection(session, work), signal);
  }

  private lease<T>(work: (session: ISession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.sessions.readCapacityReached) this.registryReads?.pool.yieldSlot();
    const phase = (session: ISession) => this.inGuard.run(true, work, session);
    return this.sessions.run(undefined, slot => {
      if (slot >= READ_LIMIT) return this.server.database('default', { consistency: 'primary' })
        .withSession(phase);
      let holder = this.guards.get(slot);
      if (!holder) {
        holder = new VpsGuardLease(() => this.server.database('default', { consistency: 'primary' }));
        this.guards.set(slot, holder);
      }
      return holder.run(phase, signal);
    }, signal);
  }
}
