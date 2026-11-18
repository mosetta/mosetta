// the runtime module's types come from a local shim (no @cloudflare/workers-types in the repo)
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../cloudflareWorkers.d.ts" />
// THE PROJECT'S DATABASE (ADR-0087): a SQLite database per project, kept by the host in a Durable
// Object of the project's own — the engine keeps the projects apart, not a column in a shared
// table. A server action's isolate gets a stub (`DATABASE` in its env) fixed to its project by the
// host: it speaks `query` and `batch`, in rows and columns, and names no database — whatever it
// says reaches its own file and nothing else. The D1-shaped client is the framework's, built in the
// isolate over these two words (@mosetta/server-action/server, database.ts).
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '../factory/shared';
import type { IHostContext } from '../storeCapability';

/** the Durable Object namespace of `ProjectDatabase`, narrowed to the calls made of it */
export interface IProjectDatabaseNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): IDatabaseRpc;
}

export interface IDatabaseEnv {
  /** Business SQL only. Bind ProjectAppDatabase, never the legacy or internal namespace. */
  readonly PROJECT_DATABASE?: IProjectDatabaseNamespace;
}

/** whose database a stub reaches: the project it was granted to (props stay on the host's side) */
export interface IDatabaseGrantProps {
  readonly project: string;
}

/** a parameter as SQLite takes it: null, a number, a string, bytes; a boolean as 1 or 0 */
function parameterOf(value: unknown): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  throw new Error(`a parameter may be null, a number, a string, a boolean or bytes — not ${typeof value}`);
}

/**
 * One project's database: its own SQLite in this object's storage. `query` runs one statement (or
 * a script without parameters) and answers the last statement's rows with what was changed;
 * `batch` runs several in one transaction — all apply, or none. The project is the object's name,
 * given by the host; the object knows nothing else about it.
 */
export class ProjectDatabase extends DurableObject implements IDatabaseRpc {
  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    return Promise.resolve(this.run(sql, params));
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    return Promise.resolve(this.ctx.storage.transactionSync(() => statements.map((s) => this.run(s.sql, s.params))));
  }

  /**
   * The schema's steps not applied yet, in order, in one transaction: the database remembers the
   * names it has (`_mosetta_migrations`), so a step runs once however often the list comes.
   */
  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return Promise.resolve(this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      const done = new Set(sql.exec<{ name: string }>('SELECT name FROM _mosetta_migrations').toArray().map((row) => row.name));
      const applied: string[] = [];
      for (const step of migrations) {
        if (done.has(step.name)) continue;
        sql.exec(step.sql);
        sql.exec('INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)', step.name, new Date().toISOString());
        applied.push(step.name);
      }
      return applied;
    }));
  }

  private run(sql: string, params: readonly unknown[]): IDatabaseQuery {
    const cursor = this.ctx.storage.sql.exec(sql, ...params.map(parameterOf));
    // the rows first: the counts are whole once the cursor is spent
    const rows = [...cursor.raw()];
    const { columnNames: columns, rowsRead, rowsWritten } = cursor;
    // what the statement changed, as SQLite counts it — asked only when something was written
    const changed = rowsWritten > 0 ? this.ctx.storage.sql.exec<{ changes: number; id: number }>('SELECT changes() AS changes, last_insert_rowid() AS id').one() : null;
    return { columns, rows, changes: changed?.changes ?? 0, lastRowId: changed?.id ?? 0, rowsRead, rowsWritten };
  }
}

/** New business namespace. The legacy ProjectDatabase class and its object names are retained. */
export class ProjectAppDatabase extends ProjectDatabase {}

/** Root-only editor/service metadata namespace. No application capability reaches this class. */
export class ProjectInternalDatabase extends ProjectDatabase {}

/**
 * The capability behind every `DATABASE` stub of a server action's isolate: the words of the
 * project's object, the project fixed by the host in the grant's props. The isolate names nothing;
 * a host with no `PROJECT_DATABASE` bound has no databases, and says so.
 */
export class DatabaseCapability extends WorkerEntrypoint<IDatabaseEnv, IDatabaseGrantProps> implements IDatabaseRpc {
  query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    return this.#own().query(sql, params);
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    return this.#own().batch(statements);
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return this.#own().migrate(migrations);
  }

  #own(): IDatabaseRpc {
    const namespace = this.env.PROJECT_DATABASE;
    if (!namespace) throw new Error('no database here: this host has no PROJECT_DATABASE bound');
    return namespace.get(namespace.idFromName(this.ctx.props.project));
  }
}

/**
 * The runner's database grant for one project: a stub through `ctx.exports` (the capability
 * offered as `DatabaseCapability`). None where the Worker does not offer it (node, tests), or
 * where the host serves no project it knows.
 */
export function databaseThrough(ctx: IHostContext | undefined, projectId: string | null | undefined): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as ((options: { props: IDatabaseGrantProps }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}
