// Portable ISqlDatabase and IDatabaseRpc adapters backed by HranaPipelineClient.
import { SqliteValidationError } from './errors';
import { HranaValueCodec } from './hranaCodec';
import { HranaPipelineClient } from './hranaPipelineClient';
import type { IHranaClientConfig } from './hranaProtocol';
import { SqlMigrationRunner, SqlScriptSplitter } from './migrations';
import { EMPTY_DATABASE_QUERY } from './types';
import type {
  IDatabaseQuery,
  IDatabaseRpc,
  IDatabaseStatement,
  IMigration,
  ISqlDatabase,
  ISqlStatement,
} from './types';

export interface IHranaStatementConfig {
  readonly owner: HranaSqlDatabase;
  readonly client: HranaPipelineClient;
  readonly sql: string;
  readonly params?: readonly unknown[];
}

/** Prepared statement bound to a `HranaSqlDatabase` instance. */
export class HranaStatement implements ISqlStatement {
  readonly owner: HranaSqlDatabase;

  private readonly client: HranaPipelineClient;

  readonly sql: string;

  readonly params: readonly unknown[];

  constructor(config: IHranaStatementConfig) {
    this.owner = config.owner;
    this.client = config.client;
    this.sql = config.sql;
    this.params = config.params ?? [];
  }

  bind(...values: unknown[]): ISqlStatement {
    return new HranaStatement({
      owner: this.owner,
      client: this.client,
      sql: this.sql,
      params: values,
    });
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const query = await this.client.executeOne(this.sql, this.params);
    if (query.rows.length === 0) return null;
    return HranaValueCodec.rowToObject<T>(query.columns, query.rows[0]);
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const query = await this.client.executeOne(this.sql, this.params);
    return {
      results: query.rows.map((row) => HranaValueCodec.rowToObject<T>(query.columns, row)),
    };
  }

  async run(): Promise<{ meta: { changes?: number } }> {
    const query = await this.client.executeOne(this.sql, this.params);
    return { meta: { changes: query.changes } };
  }
}

/** Portable `ISqlDatabase` client speaking Hrana HTTP v2 (`/v2/pipeline`). */
export class HranaSqlDatabase implements ISqlDatabase {
  private readonly client: HranaPipelineClient;

  constructor(config: IHranaClientConfig | HranaPipelineClient) {
    this.client = config instanceof HranaPipelineClient ? config : new HranaPipelineClient(config);
  }

  prepare(sql: string): ISqlStatement {
    return new HranaStatement({ owner: this, client: this.client, sql });
  }

  async batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]> {
    if (statements.length === 0) return [];
    const items: IDatabaseStatement[] = statements.map((stmt) => {
      if (!(stmt instanceof HranaStatement) || stmt.owner !== this) {
        throw new SqliteValidationError(
          'batch() only accepts statements created by this HranaSqlDatabase instance',
          { field: 'statements' },
        );
      }
      return { sql: stmt.sql, params: stmt.params };
    });
    const results = await this.client.executeBatch(items, true);
    return results.map((query) => ({ meta: { changes: query.changes } }));
  }
}

/** Portable `IDatabaseRpc` client speaking Hrana HTTP v2 (`/v2/pipeline`). */
export class HranaDatabaseRpc implements IDatabaseRpc {
  private readonly client: HranaPipelineClient;

  private readonly sqlDb: HranaSqlDatabase;

  constructor(config: IHranaClientConfig) {
    this.client = new HranaPipelineClient(config);
    this.sqlDb = new HranaSqlDatabase(this.client);
  }

  /** Returns an `ISqlDatabase` view sharing the same Hrana pipeline client. */
  asSqlDatabase(): HranaSqlDatabase {
    return this.sqlDb;
  }

  async query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
    if (params.length === 0) {
      const statements = SqlScriptSplitter.split(sql);
      if (statements.length === 0) return EMPTY_DATABASE_QUERY;
      if (statements.length === 1) {
        return this.client.executeOne(statements[0], []);
      }
      const results = await this.client.executeBatch(
        statements.map((stmt) => ({ sql: stmt, params: [] })),
        false,
      );
      return results[results.length - 1] ?? EMPTY_DATABASE_QUERY;
    }
    return this.client.executeOne(sql, params);
  }

  batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
    return this.client.executeBatch(statements, true);
  }

  migrate(migrations: readonly IMigration[]): Promise<string[]> {
    return SqlMigrationRunner.apply(this.sqlDb, migrations);
  }
}
