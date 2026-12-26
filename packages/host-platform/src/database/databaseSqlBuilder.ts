// Zero-dependency SQL identifier quoting, PRAGMA table_info parser, and whitelisted DML/SELECT builders.
import type { IDatabaseQuery } from '@mosetta/server-action/server';
import type { TReadOnlySqlResult } from './databaseSqlLexer';
import { clampRowLimit, normalizeWriteValue, scalarToText } from './databaseValues';

export const DATABASE_MIGRATIONS_TABLE = '_mosetta_migrations';
export const DATABASE_ROWID_ALIAS = '__mosetta_rowid__';
export const DATABASE_ROWID_COLUMN = '_rowid_';
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;
export const DEFAULT_QUERY_LIMIT = 500;
export const MAX_QUERY_LIMIT = 500;

export interface ITableColumnInfo {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly defaultValue: string | null;
  readonly pk: number;
}

export type TTablePkMode = 'pk' | 'rowid' | 'none';

export interface IParsedTableSchema {
  readonly columns: readonly ITableColumnInfo[];
  readonly pkColumns: readonly string[];
  readonly pkMode: TTablePkMode;
}

export type TSqlBuildErrorCode
  = | 'READ_ONLY_TABLE'
    | 'TABLE_NOT_EDITABLE'
    | 'UNKNOWN_COLUMN'
    | 'INVALID_SORT_COLUMN'
    | 'MISSING_PRIMARY_KEY'
    | 'INVALID_VALUE';

export type TBuildSqlResult
  = | { readonly ok: true; readonly sql: string; readonly params: readonly unknown[] }
    | { readonly ok: false; readonly code: TSqlBuildErrorCode; readonly message: string };

export type TBuildSelectResult
  = | {
    readonly ok: true;
    readonly countSql: string;
    readonly countParams: readonly unknown[];
    readonly rowsSql: string;
    readonly rowsParams: readonly unknown[];
    readonly sort: { readonly column: string; readonly direction: 'asc' | 'desc' } | null;
  }
  | { readonly ok: false; readonly code: TSqlBuildErrorCode; readonly message: string };

/** True for internal SQLite metadata tables (`sqlite_*`). */
export function isSystemSqliteTable(name: string): boolean {
  return /^sqlite_/i.test(name);
}

/** True for tables that must never be mutated through the Workbench Database browser. */
export function isReadOnlyTable(name: string): boolean {
  return name.toLowerCase() === DATABASE_MIGRATIONS_TABLE || isSystemSqliteTable(name);
}

/** Safely quotes a validated SQLite identifier using doubled double-quotes. */
export function quoteSqlIdentifier(name: string): string {
  if (!name || name.includes('\0')) return '""';
  return `"${name.replace(/"/g, '""')}"`;
}

/** Parses `PRAGMA table_info` output into normalized column descriptors and PK strategy. */
export function parseTableColumns(query: IDatabaseQuery): IParsedTableSchema {
  const index = new Map<string, number>();
  query.columns.forEach((col, i) => index.set(col.toLowerCase(), i));
  const at = (row: readonly unknown[], key: string, fallback: number): unknown => row[index.get(key) ?? fallback];
  const columns: ITableColumnInfo[] = query.rows.map((row) => {
    const rawDefault = at(row, 'dflt_value', 4);
    return {
      cid: Number(at(row, 'cid', 0) ?? 0),
      name: scalarToText(at(row, 'name', 1)),
      type: scalarToText(at(row, 'type', 2)),
      notNull: Number(at(row, 'notnull', 3) ?? 0) !== 0,
      defaultValue: rawDefault === null || rawDefault === undefined ? null : scalarToText(rawDefault),
      pk: Number(at(row, 'pk', 5) ?? 0),
    };
  });
  const pkColumns = columns.filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name);
  if (pkColumns.length > 0) return { columns, pkColumns, pkMode: 'pk' };
  const hasRowidConflict = columns.some((col) => col.name.toLowerCase() === DATABASE_ROWID_COLUMN);
  return { columns, pkColumns: hasRowidConflict ? [] : [DATABASE_ROWID_COLUMN], pkMode: hasRowidConflict ? 'none' : 'rowid' };
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

// Balanced binary OR tree keeps SQLite expression depth O(log N), well under the 100-level limit.
function joinBalancedOr(clauses: readonly string[]): string {
  if (clauses.length === 1) return clauses[0];
  const mid = Math.floor(clauses.length / 2);
  return `(${joinBalancedOr(clauses.slice(0, mid))} OR ${joinBalancedOr(clauses.slice(mid))})`;
}

function resolveCanonicalColumn(columns: readonly ITableColumnInfo[], name: string): string | null {
  const found = columns.find((col) => col.name === name);
  return found ? found.name : null;
}

/** Builds parameterized count and paged SELECT statements strictly against whitelisted columns. */
export function buildSelectRowsSql(options: {
  readonly table: string;
  readonly schema: IParsedTableSchema;
  readonly limit: number;
  readonly offset: number;
  readonly sortColumn?: string | null;
  readonly sortDir?: 'asc' | 'desc';
  readonly search?: string;
}): TBuildSelectResult {
  const { table, schema, limit, offset, sortDir = 'asc', search = '' } = options;
  const quotedTable = quoteSqlIdentifier(table);
  const directionSql = sortDir === 'desc' ? 'DESC' : 'ASC';

  let orderSql = '';
  let resolvedSort: { readonly column: string; readonly direction: 'asc' | 'desc' } | null = null;
  if (options.sortColumn) {
    const canonical = resolveCanonicalColumn(schema.columns, options.sortColumn);
    if (!canonical) {
      return { ok: false, code: 'INVALID_SORT_COLUMN', message: `Unknown sort column "${options.sortColumn}"` };
    }
    orderSql = ` ORDER BY ${quoteSqlIdentifier(canonical)} ${directionSql}`;
    resolvedSort = { column: canonical, direction: sortDir };
  } else if (schema.pkMode === 'pk' && schema.pkColumns.length > 0) {
    orderSql = ` ORDER BY ${schema.pkColumns.map(quoteSqlIdentifier).join(', ')} ASC`;
  } else if (schema.pkMode === 'rowid') {
    orderSql = ` ORDER BY ${quoteSqlIdentifier(DATABASE_ROWID_COLUMN)} ASC`;
  }

  const trimmedSearch = search.trim();
  const whereParams: unknown[] = [];
  let whereSql = '';
  if (trimmedSearch && schema.columns.length > 0) {
    const pattern = `%${escapeLikePattern(trimmedSearch)}%`;
    const clauses = schema.columns.map((col) => {
      const q = quoteSqlIdentifier(col.name);
      whereParams.push(pattern);
      return `(typeof(${q}) != 'blob' AND CAST(${q} AS TEXT) LIKE ? ESCAPE '\\')`;
    });
    whereSql = ` WHERE ${joinBalancedOr(clauses)}`;
  }

  const selectCols = schema.columns.map((col) => quoteSqlIdentifier(col.name));
  const projection = schema.pkMode === 'rowid'
    ? [`${quoteSqlIdentifier(DATABASE_ROWID_COLUMN)} AS ${quoteSqlIdentifier(DATABASE_ROWID_ALIAS)}`, ...selectCols]
    : selectCols;
  const columnsSql = projection.length > 0 ? projection.join(', ') : '1';
  return {
    ok: true,
    countSql: `SELECT COUNT(*) AS count FROM ${quotedTable}${whereSql}`,
    countParams: [...whereParams],
    rowsSql: `SELECT ${columnsSql} FROM ${quotedTable}${whereSql}${orderSql} LIMIT ? OFFSET ?`,
    rowsParams: [...whereParams, limit, offset],
    sort: resolvedSort,
  };
}

function buildPkWhereClause(
  schema: IParsedTableSchema,
  pkValues: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly sql: string; readonly params: readonly unknown[] } | { readonly ok: false; readonly code: TSqlBuildErrorCode; readonly message: string } {
  if (schema.pkMode === 'none' || schema.pkColumns.length === 0) {
    return { ok: false, code: 'TABLE_NOT_EDITABLE', message: 'This table has no accessible primary key or rowid for row mutations' };
  }
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const key of schema.pkColumns) {
    if (!Object.prototype.hasOwnProperty.call(pkValues, key)) {
      return { ok: false, code: 'MISSING_PRIMARY_KEY', message: `Missing primary key value for "${key}"` };
    }
    const val = pkValues[key];
    const quoted = quoteSqlIdentifier(key);
    if (val === null) {
      parts.push(`${quoted} IS NULL`);
    } else {
      const normalized = normalizeWriteValue(val);
      if (!normalized.ok) return { ok: false, code: 'INVALID_VALUE', message: normalized.message };
      parts.push(`${quoted} = ?`);
      params.push(normalized.value);
    }
  }
  return { ok: true, sql: parts.join(' AND '), params };
}

/** Builds a strictly parameterized cell UPDATE statement against whitelisted table/column/PK names. */
export function buildUpdateCellSql(options: {
  readonly table: string;
  readonly schema: IParsedTableSchema;
  readonly pkValues: Readonly<Record<string, unknown>>;
  readonly column: string;
  readonly value: unknown;
}): TBuildSqlResult {
  if (isReadOnlyTable(options.table)) {
    return { ok: false, code: 'READ_ONLY_TABLE', message: `Table "${options.table}" is strictly read-only` };
  }
  const canonicalCol = resolveCanonicalColumn(options.schema.columns, options.column);
  if (!canonicalCol) {
    return { ok: false, code: 'UNKNOWN_COLUMN', message: `Column "${options.column}" does not exist in "${options.table}"` };
  }
  const normalized = normalizeWriteValue(options.value);
  if (!normalized.ok) return { ok: false, code: 'INVALID_VALUE', message: normalized.message };
  const where = buildPkWhereClause(options.schema, options.pkValues);
  if (!where.ok) return where;
  return {
    ok: true,
    sql: `UPDATE ${quoteSqlIdentifier(options.table)} SET ${quoteSqlIdentifier(canonicalCol)} = ? WHERE ${where.sql}`,
    params: [normalized.value, ...where.params],
  };
}

/** Builds a strictly parameterized INSERT statement from a map of whitelisted column values. */
export function buildInsertRowSql(options: {
  readonly table: string;
  readonly schema: IParsedTableSchema;
  readonly values: Readonly<Record<string, unknown>>;
}): TBuildSqlResult {
  if (isReadOnlyTable(options.table)) {
    return { ok: false, code: 'READ_ONLY_TABLE', message: `Table "${options.table}" is strictly read-only` };
  }
  const entries = Object.entries(options.values);
  const quotedTable = quoteSqlIdentifier(options.table);
  if (entries.length === 0) {
    return { ok: true, sql: `INSERT INTO ${quotedTable} DEFAULT VALUES`, params: [] };
  }
  const cols: string[] = [];
  const placeholders: string[] = [];
  const params: unknown[] = [];
  for (const [key, rawValue] of entries) {
    const canonical = resolveCanonicalColumn(options.schema.columns, key);
    if (!canonical) {
      return { ok: false, code: 'UNKNOWN_COLUMN', message: `Column "${key}" does not exist in "${options.table}"` };
    }
    const normalized = normalizeWriteValue(rawValue);
    if (!normalized.ok) return { ok: false, code: 'INVALID_VALUE', message: normalized.message };
    cols.push(quoteSqlIdentifier(canonical));
    placeholders.push('?');
    params.push(normalized.value);
  }
  return {
    ok: true,
    sql: `INSERT INTO ${quotedTable} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
    params,
  };
}

/** Builds a strictly parameterized DELETE statement targeting one row by PK or rowid. */
export function buildDeleteRowSql(options: {
  readonly table: string;
  readonly schema: IParsedTableSchema;
  readonly pkValues: Readonly<Record<string, unknown>>;
}): TBuildSqlResult {
  if (isReadOnlyTable(options.table)) {
    return { ok: false, code: 'READ_ONLY_TABLE', message: `Table "${options.table}" is strictly read-only` };
  }
  const where = buildPkWhereClause(options.schema, options.pkValues);
  if (!where.ok) return where;
  return {
    ok: true,
    sql: `DELETE FROM ${quoteSqlIdentifier(options.table)} WHERE ${where.sql}`,
    params: where.params,
  };
}

/** Wraps SELECT/WITH queries with `LIMIT (maxRows + 1)` so truncation is detected without scanning full tables. */
export function buildLimitedReadOnlyQuerySql(
  validated: Extract<TReadOnlySqlResult, { readonly ok: true }>,
  maxRows: number,
): { readonly sql: string; readonly params: readonly unknown[]; readonly wrapped: boolean } {
  const limit = clampRowLimit(maxRows, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT);
  if (!validated.wrappable) {
    return { sql: validated.sql, params: [], wrapped: false };
  }
  return {
    sql: `SELECT * FROM (${validated.sql}\n) LIMIT ?`,
    params: [limit + 1],
    wrapped: true,
  };
}
