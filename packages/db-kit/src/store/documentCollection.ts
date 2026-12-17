import type { IDatabase, IMigration, TDatabaseValue } from '@mosetta/server-action/server';
import { ActionErrors, withStoreErrors } from '../errors/actionErrors';
import { paginateCursor } from '../pagination/cursor';
import type { ICursorPage } from '../pagination/cursor';
import { resolveCollectionSchema } from './schema';
import type {
  IDocumentCodec,
  IDocumentColumns,
  IDocumentErrorSpec,
  IDocumentExtraColumn,
  IResolvedSchema,
} from './schema';

const DEFAULT_CONFLICT: IDocumentErrorSpec = {
  code: 'DOCUMENT_CONFLICT',
  message: 'Document already exists or was modified concurrently.',
};

const DEFAULT_UNAVAILABLE: IDocumentErrorSpec = {
  code: 'STORE_UNAVAILABLE',
  message: 'The document store is unavailable.',
};

/** Configuration for a `DocumentCollection<T>` over `IDatabase`. */
export interface IDocumentCollectionOptions<T> {
  readonly table: string;
  readonly migrationName?: string;
  readonly columns?: IDocumentColumns;
  readonly extraColumns?: readonly IDocumentExtraColumn<T>[];
  readonly codec?: IDocumentCodec<T>;
  readonly idOf?: (item: T) => string;
  readonly revisionOf?: (item: T) => number;
  readonly withRevision?: (item: T, revision: number) => T;
  readonly conflictError?: IDocumentErrorSpec;
  readonly unavailableError?: IDocumentErrorSpec;
}

/** Optional pagination and equality filters for `DocumentCollection.list()`. */
export interface IDocumentListOptions {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly maxLimit?: number;
  readonly where?: Readonly<Record<string, TDatabaseValue>>;
}

function defaultIdOf<T>(item: T): string {
  const id = (item as Record<string, unknown> | null)?.id;
  if (typeof id !== 'string' || !id) {
    throw ActionErrors.badRequest('INVALID_DOCUMENT_ID', 'Document must have a non-empty string id.');
  }
  return id;
}

function defaultRevisionOf<T>(item: T): number {
  const revision = (item as Record<string, unknown> | null)?.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw ActionErrors.badRequest('INVALID_DOCUMENT_REVISION', 'Document must have a non-negative integer revision.');
  }
  return revision;
}

function defaultWithRevision<T>(item: T, revision: number): T {
  return { ...(item as Record<string, unknown>), revision } as T;
}

function isStringCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function assertValidRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw ActionErrors.badRequest('INVALID_DOCUMENT_REVISION', 'Document revision must be a non-negative integer.');
  }
}

function assertValidId(id: string): void {
  if (typeof id !== 'string' || !id) {
    throw ActionErrors.badRequest('INVALID_DOCUMENT_ID', 'Document id must be a non-empty string.');
  }
}

/**
 * Project-scoped JSON document collection over `IDatabase` with optimistic locking,
 * `O(1)` `json_each` batch reads, cursor pagination, and automatic schema migration.
 */
export class DocumentCollection<T> {
  readonly migrations: readonly IMigration[];

  private readonly schema: IResolvedSchema<T>;

  private readonly codec: IDocumentCodec<T>;

  private readonly idOf: (item: T) => string;

  private readonly revisionOf: (item: T) => number;

  private readonly withRevision: (item: T, revision: number) => T;

  private readonly conflictError: IDocumentErrorSpec;

  private readonly unavailableError: IDocumentErrorSpec;

  constructor(private readonly db: IDatabase, options: IDocumentCollectionOptions<T>) {
    this.schema = resolveCollectionSchema(options);
    this.migrations = this.schema.migrations;
    this.codec = options.codec ?? {
      encode: (item) => JSON.stringify(item),
      decode: (raw) => JSON.parse(raw) as T,
    };
    this.idOf = options.idOf ?? defaultIdOf;
    this.revisionOf = options.revisionOf ?? defaultRevisionOf;
    this.withRevision = options.withRevision ?? defaultWithRevision;
    this.conflictError = options.conflictError ?? DEFAULT_CONFLICT;
    this.unavailableError = options.unavailableError ?? DEFAULT_UNAVAILABLE;
  }

  get(projectId: string, id: string): Promise<T | null> {
    return this.run(async () => {
      const { table, columns, selectSql } = this.schema;
      const row = await this.db.prepare(
        `SELECT ${selectSql} FROM ${table} WHERE ${columns.project} = ? AND ${columns.id} = ?`,
      ).bind(projectId, id).first<Record<string, TDatabaseValue>>();
      return row ? this.decodeRow(row) : null;
    });
  }

  getMany(projectId: string, ids: readonly string[]): Promise<T[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.run(async () => {
      const { table, columns, selectSql } = this.schema;
      const { results } = await this.db.prepare(
        `SELECT ${selectSql} FROM ${table} WHERE ${columns.project} = ? AND ${columns.id} IN (SELECT value FROM json_each(?)) ORDER BY ${columns.id} ASC`,
      ).bind(projectId, JSON.stringify(ids)).all<Record<string, TDatabaseValue>>();
      return results.map((row) => this.decodeRow(row));
    });
  }

  list(projectId: string, options?: IDocumentListOptions): Promise<ICursorPage<T>> {
    return this.run(async () => {
      const filter = this.buildWhereClause(projectId, options?.where);
      const { table, columns, selectSql } = this.schema;
      if (options?.limit === undefined && !options?.cursor) {
        const { results } = await this.db.prepare(
          `SELECT ${selectSql} FROM ${table} WHERE ${filter.sql} ORDER BY ${columns.id} ASC`,
        ).bind(...filter.params).all<Record<string, TDatabaseValue>>();
        return { items: results.map((row) => this.decodeRow(row)), nextCursor: null, hasMore: false };
      }
      return paginateCursor<T, string>({
        cursor: options.cursor,
        limit: options.limit,
        maxLimit: options.maxLimit,
        validateCursor: isStringCursor,
        cursorOf: this.idOf,
        fetch: async ({ cursor, limit }) => {
          const cursorSql = cursor ? ` AND ${columns.id} > ?` : '';
          const params = cursor ? [...filter.params, cursor, limit] : [...filter.params, limit];
          const { results } = await this.db.prepare(
            `SELECT ${selectSql} FROM ${table} WHERE ${filter.sql}${cursorSql} ORDER BY ${columns.id} ASC LIMIT ?`,
          ).bind(...params).all<Record<string, TDatabaseValue>>();
          return results.map((row) => this.decodeRow(row));
        },
      });
    });
  }

  async save(projectId: string, item: T): Promise<T> {
    const id = this.idOf(item);
    const expectedRevision = this.revisionOf(item);
    assertValidId(id);
    assertValidRevision(expectedRevision);
    return this.run(async () => {
      const saved = this.withRevision(item, expectedRevision + 1);
      const encoded = this.codec.encode(saved);
      const extraValues = this.schema.extraColumns.map((col) => col.valueOf(saved));
      const result = expectedRevision === 0
        ? await this.insertRow({ projectId, id, revision: expectedRevision + 1, encoded, extraValues })
        : await this.updateRow({ projectId, id, expectedRevision, encoded, extraValues });
      if (!result.meta.changes) {
        throw ActionErrors.conflict(this.conflictError.code, this.conflictError.message);
      }
      return saved;
    });
  }

  async remove(projectId: string, id: string, expectedRevision?: number): Promise<boolean> {
    if (expectedRevision !== undefined) assertValidRevision(expectedRevision);
    return this.run(async () => {
      const { table, columns } = this.schema;
      if (expectedRevision === undefined) {
        const result = await this.db.prepare(
          `DELETE FROM ${table} WHERE ${columns.project} = ? AND ${columns.id} = ?`,
        ).bind(projectId, id).run();
        return result.meta.changes > 0;
      }
      const result = await this.db.prepare(
        `DELETE FROM ${table} WHERE ${columns.project} = ? AND ${columns.id} = ? AND ${columns.revision} = ?`,
      ).bind(projectId, id, expectedRevision).run();
      if (result.meta.changes > 0) return true;
      const existing = await this.db.prepare(
        `SELECT ${columns.revision} FROM ${table} WHERE ${columns.project} = ? AND ${columns.id} = ?`,
      ).bind(projectId, id).first<number>(columns.revision);
      if (existing !== null) {
        throw ActionErrors.conflict(this.conflictError.code, this.conflictError.message);
      }
      return false;
    });
  }

  private run<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    return withStoreErrors(this.unavailableError.code, this.unavailableError.message, async () => {
      await this.db.migrate(this.migrations);
      return operation();
    });
  }

  private decodeRow(row: Readonly<Record<string, TDatabaseValue>>): T {
    const raw = row[this.schema.columns.data];
    if (typeof raw !== 'string') {
      throw ActionErrors.unavailable(this.unavailableError.code, this.unavailableError.message);
    }
    return this.codec.decode(raw, row);
  }

  private buildWhereClause(
    projectId: string,
    where?: Readonly<Record<string, TDatabaseValue>>,
  ): { readonly sql: string; readonly params: TDatabaseValue[] } {
    const clauses = [`${this.schema.columns.project} = ?`];
    const params: TDatabaseValue[] = [projectId];
    if (!where) return { sql: clauses.join(' AND '), params };
    for (const [column, value] of Object.entries(where)) {
      if (!this.schema.extraColumnNames.has(column)) {
        throw ActionErrors.badRequest('INVALID_FILTER_COLUMN', `Unknown filter column "${column}".`);
      }
      if (value === null) {
        clauses.push(`${column} IS NULL`);
      } else {
        clauses.push(`${column} = ?`);
        params.push(value);
      }
    }
    return { sql: clauses.join(' AND '), params };
  }

  private insertRow(args: {
    readonly projectId: string;
    readonly id: string;
    readonly revision: number;
    readonly encoded: string;
    readonly extraValues: readonly TDatabaseValue[];
  }): Promise<{ success: true; meta: { readonly changes: number } }> {
    const { table, columns, extraColumns } = this.schema;
    const names = [columns.project, columns.id, columns.revision, columns.data, ...extraColumns.map((col) => col.name)];
    const placeholders = names.map(() => '?').join(', ');
    return this.db.prepare(
      `INSERT INTO ${table} (${names.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${columns.project}, ${columns.id}) DO NOTHING`,
    ).bind(args.projectId, args.id, args.revision, args.encoded, ...args.extraValues).run();
  }

  private updateRow(args: {
    readonly projectId: string;
    readonly id: string;
    readonly expectedRevision: number;
    readonly encoded: string;
    readonly extraValues: readonly TDatabaseValue[];
  }): Promise<{ success: true; meta: { readonly changes: number } }> {
    const { table, columns, extraColumns } = this.schema;
    const assignments = [
      `${columns.revision} = ?`,
      `${columns.data} = ?`,
      ...extraColumns.map((col) => `${col.name} = ?`),
    ];
    return this.db.prepare(
      `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${columns.project} = ? AND ${columns.id} = ? AND ${columns.revision} = ?`,
    ).bind(
      args.expectedRevision + 1,
      args.encoded,
      ...args.extraValues,
      args.projectId,
      args.id,
      args.expectedRevision,
    ).run();
  }
}
