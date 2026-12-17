import type { IMigration, TDatabaseValue } from '@mosetta/server-action/server';
import { ActionErrors } from '../errors/actionErrors';

const SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

/** Default shape of a document stored in `DocumentCollection`. */
export interface IDocumentRecord {
  readonly id: string;
  readonly revision: number;
}

/** Optional custom column names for the core `(project_id, id, revision, data_json)` schema. */
export interface IDocumentColumns {
  readonly project?: string;
  readonly id?: string;
  readonly revision?: string;
  readonly data?: string;
}

/** Extra typed column stored alongside the JSON payload (optionally indexed by project). */
export interface IDocumentExtraColumn<T> {
  readonly name: string;
  readonly definition: string;
  readonly valueOf: (item: T) => TDatabaseValue;
  readonly indexed?: boolean;
}

/** Custom JSON/row serializer for `DocumentCollection`. */
export interface IDocumentCodec<T> {
  readonly encode: (item: T) => string;
  readonly decode: (rawJson: string, row: Readonly<Record<string, TDatabaseValue>>) => T;
}

/** Error code and message pair for conflict or storage-unavailable failures. */
export interface IDocumentErrorSpec {
  readonly code: string;
  readonly message: string;
}

/** Resolved core column names after applying defaults and identifier validation. */
export interface IResolvedColumns {
  readonly project: string;
  readonly id: string;
  readonly revision: string;
  readonly data: string;
}

/** Validated schema metadata and built-in migration for a `DocumentCollection`. */
export interface IResolvedSchema<T> {
  readonly table: string;
  readonly columns: IResolvedColumns;
  readonly extraColumns: readonly IDocumentExtraColumn<T>[];
  readonly extraColumnNames: ReadonlySet<string>;
  readonly selectSql: string;
  readonly migrations: readonly IMigration[];
}

export function validateSqlIdentifier(name: string, label: string): string {
  if (!SQL_IDENT_RE.test(name)) {
    throw ActionErrors.badRequest('INVALID_COLLECTION_SCHEMA', `Invalid SQL ${label} identifier "${name}".`);
  }
  return name;
}

function validateExtraColumn<T>(column: IDocumentExtraColumn<T>, seen: Set<string>): void {
  validateSqlIdentifier(column.name, 'extra column');
  if (seen.has(column.name)) {
    throw ActionErrors.badRequest('INVALID_COLLECTION_SCHEMA', `Duplicate column "${column.name}" in collection schema.`);
  }
  seen.add(column.name);
  if (!column.definition.trim() || column.definition.includes(';')) {
    throw ActionErrors.badRequest('INVALID_COLLECTION_SCHEMA', `Invalid SQL definition for column "${column.name}".`);
  }
}

export function resolveCollectionSchema<T>(options: {
  readonly table: string;
  readonly migrationName?: string;
  readonly columns?: IDocumentColumns;
  readonly extraColumns?: readonly IDocumentExtraColumn<T>[];
}): IResolvedSchema<T> {
  const table = validateSqlIdentifier(options.table, 'table');
  const columns: IResolvedColumns = {
    project: validateSqlIdentifier(options.columns?.project ?? 'project_id', 'project column'),
    id: validateSqlIdentifier(options.columns?.id ?? 'id', 'id column'),
    revision: validateSqlIdentifier(options.columns?.revision ?? 'revision', 'revision column'),
    data: validateSqlIdentifier(options.columns?.data ?? 'data_json', 'data column'),
  };
  const seen = new Set<string>([columns.project, columns.id, columns.revision, columns.data]);
  if (seen.size !== 4) {
    throw ActionErrors.badRequest('INVALID_COLLECTION_SCHEMA', 'Core collection column names must be distinct.');
  }
  const extraColumns = options.extraColumns ?? [];
  for (const col of extraColumns) validateExtraColumn(col, seen);

  const columnDefs = [
    `${columns.project} TEXT NOT NULL`,
    `${columns.id} TEXT NOT NULL`,
    `${columns.revision} INTEGER NOT NULL`,
    `${columns.data} TEXT NOT NULL`,
    ...extraColumns.map((col) => `${col.name} ${col.definition.trim()}`),
    `PRIMARY KEY (${columns.project}, ${columns.id})`,
  ];
  const indexSql = extraColumns
    .filter((col) => col.indexed)
    .map((col) => `CREATE INDEX IF NOT EXISTS idx_${table}_${col.name} ON ${table} (${columns.project}, ${col.name});`);
  const createSql = `CREATE TABLE IF NOT EXISTS ${table} (\n  ${columnDefs.join(',\n  ')}\n);`;
  const sql = indexSql.length > 0 ? `${createSql}\n${indexSql.join('\n')}` : createSql;
  const migrationName = options.migrationName ?? `@mosetta/db-kit/${table}-v1`;
  const selectCols = [columns.id, columns.revision, columns.data, ...extraColumns.map((col) => col.name)];

  return {
    table,
    columns,
    extraColumns,
    extraColumnNames: new Set(extraColumns.map((col) => col.name)),
    selectSql: selectCols.join(', '),
    migrations: [{ name: migrationName, sql }],
  };
}
