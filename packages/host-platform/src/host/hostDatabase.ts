// Portable Workbench Database HTTP door (`/__mosetta__/database/*`) over `IDatabaseRpc`.
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import {
  buildDeleteRowSql,
  buildInsertRowSql,
  buildLimitedReadOnlyQuerySql,
  buildSelectRowsSql,
  buildUpdateCellSql,
  DATABASE_MIGRATIONS_TABLE,
  DATABASE_ROWID_ALIAS,
  DATABASE_ROWID_COLUMN,
  DEFAULT_PAGE_LIMIT,
  DEFAULT_QUERY_LIMIT,
  isReadOnlyTable,
  isSystemSqliteTable,
  MAX_PAGE_LIMIT,
  MAX_QUERY_LIMIT,
  parseTableColumns,
  quoteSqlIdentifier,
} from '../database/databaseSqlBuilder';
import type { IParsedTableSchema, TBuildSqlResult } from '../database/databaseSqlBuilder';
import { validateReadOnlySql } from '../database/databaseSqlLexer';
import { clampOffset, clampRowLimit, formatSqliteError, scalarToText, serializeCellValue } from '../database/databaseValues';
import type { TSerializedCellValue } from '../database/databaseValues';

export const DATABASE_PATH = '/__mosetta__/database';
const MAX_TABLES_COUNTED = 200;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

export interface IHostDatabaseOptions {
  readonly rpc: IDatabaseRpc | null;
  readonly owner: boolean;
  readonly queryTimeoutMs?: number;
}

interface IResolvedTable {
  readonly table: string;
  readonly schema: IParsedTableSchema;
}

/** True when `pathname` targets the Workbench Database HTTP door. */
export function isDatabasePath(pathname: string): boolean {
  return pathname === DATABASE_PATH || pathname.startsWith(`${DATABASE_PATH}/`);
}

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function errorReply(status: number, code: string, message: string): Response {
  return jsonReply(status, { error: { code, message } });
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    // fallback: invalid JSON body maps to 400 BAD_REQUEST
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function listSchemaTableNames(rpc: IDatabaseRpc): Promise<string[]> {
  const res = await rpc.query(
    'SELECT name FROM sqlite_schema WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name',
    [],
  );
  return res.rows.map((row) => scalarToText(row[0])).filter((name) => Boolean(name) && !isSystemSqliteTable(name));
}

async function resolveTableSchema(rpc: IDatabaseRpc, requestedName: string): Promise<IResolvedTable | null> {
  if (!requestedName || isSystemSqliteTable(requestedName)) return null;
  const canonical = (await listSchemaTableNames(rpc)).find((name) => name === requestedName);
  if (!canonical) return null;
  const info = await rpc.query(`PRAGMA table_info(${quoteSqlIdentifier(canonical)})`, []);
  return { table: canonical, schema: parseTableColumns(info) };
}

async function handleListTables(rpc: IDatabaseRpc, owner: boolean): Promise<Response> {
  const allNames = await listSchemaTableNames(rpc);
  const hasMigrations = allNames.some((name) => name.toLowerCase() === DATABASE_MIGRATIONS_TABLE);
  const userTables = allNames.filter((name) => name.toLowerCase() !== DATABASE_MIGRATIONS_TABLE).slice(0, MAX_TABLES_COUNTED);
  const statements = userTables.map((name) => ({
    sql: `SELECT COUNT(*) AS count FROM ${quoteSqlIdentifier(name)}`,
    params: [] as readonly unknown[],
  }));
  if (hasMigrations) {
    statements.push({
      sql: `SELECT name, applied_at FROM ${quoteSqlIdentifier(DATABASE_MIGRATIONS_TABLE)} ORDER BY applied_at DESC, name DESC`,
      params: [],
    });
  }
  const results = statements.length > 0 ? await rpc.batch(statements) : [];
  const tables = userTables.map((name, i) => ({ name, rowCount: Number(results[i]?.rows[0]?.[0] ?? 0), readOnly: false }));
  const migrationRows = hasMigrations ? (results[userTables.length]?.rows ?? []) : [];
  const migrations = migrationRows.map((row) => ({ name: scalarToText(row[0]), appliedAt: scalarToText(row[1]) }));
  return jsonReply(200, {
    available: true,
    owner,
    tables,
    migrationsTable: { exists: hasMigrations, count: migrations.length, migrations },
  });
}

function shapeTableRow(
  columns: readonly string[],
  rawRow: readonly unknown[],
  schema: IParsedTableSchema,
): { readonly pk: Record<string, TSerializedCellValue>; readonly values: Record<string, TSerializedCellValue> } {
  const values: Record<string, TSerializedCellValue> = {};
  const pk: Record<string, TSerializedCellValue> = {};
  for (let i = 0; i < columns.length; i += 1) {
    const colName = columns[i];
    const serialized = serializeCellValue(rawRow[i]);
    if (schema.pkMode === 'rowid' && colName === DATABASE_ROWID_ALIAS) {
      pk[DATABASE_ROWID_COLUMN] = serialized;
      continue;
    }
    values[colName] = serialized;
    if (schema.pkMode === 'pk' && schema.pkColumns.includes(colName)) pk[colName] = serialized;
  }
  return { pk, values };
}

async function handleReadTable(request: Request, rpc: IDatabaseRpc, owner: boolean): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const requestedName = params.get('name') ?? '';
  if (!requestedName) return errorReply(400, 'BAD_REQUEST', 'Query parameter "name" is required');
  const resolved = await resolveTableSchema(rpc, requestedName);
  if (!resolved) return errorReply(404, 'TABLE_NOT_FOUND', `Table "${requestedName}" was not found`);
  const limit = clampRowLimit(params.get('limit'), DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT);
  const offset = clampOffset(params.get('offset'));
  const sortColumn = params.get('sort') || null;
  const sortDir = params.get('dir') === 'desc' ? 'desc' : 'asc';
  const search = params.get('q') ?? '';
  const built = buildSelectRowsSql({ table: resolved.table, schema: resolved.schema, limit, offset, sortColumn, sortDir, search });
  if (!built.ok) return errorReply(400, built.code, built.message);
  const [countResult, rowsResult] = await rpc.batch([
    { sql: built.countSql, params: built.countParams },
    { sql: built.rowsSql, params: built.rowsParams },
  ]);
  const total = Number(countResult?.rows[0]?.[0] ?? 0);
  const rows = (rowsResult?.rows ?? []).map((rawRow) => shapeTableRow(rowsResult.columns, rawRow, resolved.schema));
  return jsonReply(200, {
    table: resolved.table,
    readOnly: isReadOnlyTable(resolved.table),
    owner,
    pkMode: resolved.schema.pkMode,
    pkColumns: resolved.schema.pkColumns,
    columns: resolved.schema.columns,
    rows,
    total,
    limit,
    offset,
    sort: built.sort,
    search,
  });
}

async function runExistingRowMutation(rpc: IDatabaseRpc, built: TBuildSqlResult): Promise<Response> {
  if (!built.ok) return errorReply(400, built.code, built.message);
  const result = await rpc.query(built.sql, built.params);
  return result.changes > 0
    ? jsonReply(200, { ok: true, changes: result.changes })
    : errorReply(404, 'ROW_NOT_FOUND', 'No matching row was found for the provided primary key');
}

async function executeInsertRow(rpc: IDatabaseRpc, resolved: IResolvedTable, body: Record<string, unknown>): Promise<Response> {
  if (!isPlainRecord(body.values)) return errorReply(400, 'BAD_REQUEST', '"values" must be an object of column values');
  const built = buildInsertRowSql({ table: resolved.table, schema: resolved.schema, values: body.values });
  if (!built.ok) return errorReply(400, built.code, built.message);
  const result = await rpc.query(built.sql, built.params);
  return jsonReply(201, { ok: true, changes: result.changes, lastRowId: result.lastRowId });
}

async function handleRowMutation(request: Request, rpc: IDatabaseRpc, owner: boolean): Promise<Response> {
  if (!owner) return errorReply(403, 'OWNER_ONLY', 'Only a project owner may edit, insert, or delete database rows');
  const body = await readJsonObject(request);
  if (!body || typeof body.table !== 'string' || !body.table) {
    return errorReply(400, 'BAD_REQUEST', 'Provide a JSON body with "table"');
  }
  if (isReadOnlyTable(body.table)) {
    return errorReply(403, 'READ_ONLY_TABLE', `Table "${body.table}" is strictly read-only`);
  }
  const resolved = await resolveTableSchema(rpc, body.table);
  if (!resolved) return errorReply(404, 'TABLE_NOT_FOUND', `Table "${body.table}" was not found`);
  if (request.method === 'POST') return executeInsertRow(rpc, resolved, body);
  if (!isPlainRecord(body.pk)) return errorReply(400, 'BAD_REQUEST', '"pk" must be an object mapping primary key columns');
  if (request.method === 'PATCH') {
    if (typeof body.column !== 'string' || !body.column) return errorReply(400, 'BAD_REQUEST', '"column" is required');
    return runExistingRowMutation(rpc, buildUpdateCellSql({
      table: resolved.table,
      schema: resolved.schema,
      pkValues: body.pk,
      column: body.column,
      value: body.value ?? null,
    }));
  }
  return runExistingRowMutation(rpc, buildDeleteRowSql({ table: resolved.table, schema: resolved.schema, pkValues: body.pk }));
}

async function runWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ readonly timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const completed = work.then((value) => ({ timedOut: false as const, value }));
    return await Promise.race([completed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function handleReadOnlyQuery(request: Request, rpc: IDatabaseRpc, timeoutMs: number): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body || typeof body.sql !== 'string') return errorReply(400, 'BAD_REQUEST', 'Provide a JSON body with "sql"');
  const validated = validateReadOnlySql(body.sql);
  if (!validated.ok) return errorReply(400, validated.code, validated.message);
  const limit = clampRowLimit(body.limit, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT);
  const executable = buildLimitedReadOnlyQuerySql(validated, limit);
  const startedAt = Date.now();
  const raced = await runWithTimeout(rpc.query(executable.sql, executable.params), timeoutMs);
  if (raced.timedOut) return errorReply(408, 'QUERY_TIMEOUT', `Query exceeded the ${timeoutMs} ms execution timeout`);
  const durationMs = Math.max(0, Date.now() - startedAt);
  const rawRows = raced.value.rows;
  const truncated = rawRows.length > limit;
  const rows = (truncated ? rawRows.slice(0, limit) : rawRows).map((row) => row.map(serializeCellValue));
  return jsonReply(200, { columns: raced.value.columns, rows, rowCount: rows.length, truncated, limit, durationMs });
}

/** Handles `/__mosetta__/database/*` requests for authenticated Workbench members against the project app DB. */
export async function handleHostDatabase(request: Request, options: IHostDatabaseOptions): Promise<Response> {
  if (!options.rpc) return errorReply(501, 'DATABASE_UNAVAILABLE', 'This host does not expose a project application database');
  const sub = new URL(request.url).pathname.slice(DATABASE_PATH.length);
  const { method } = request;
  try {
    if (sub === '/tables') return method === 'GET' ? await handleListTables(options.rpc, options.owner) : errorReply(405, 'METHOD_NOT_ALLOWED', 'GET required');
    if (sub === '/table') return method === 'GET' ? await handleReadTable(request, options.rpc, options.owner) : errorReply(405, 'METHOD_NOT_ALLOWED', 'GET required');
    if (sub === '/row') {
      return method === 'PATCH' || method === 'POST' || method === 'DELETE'
        ? await handleRowMutation(request, options.rpc, options.owner)
        : errorReply(405, 'METHOD_NOT_ALLOWED', 'POST, PATCH, or DELETE required');
    }
    if (sub === '/query') {
      return method === 'POST'
        ? await handleReadOnlyQuery(request, options.rpc, options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS)
        : errorReply(405, 'METHOD_NOT_ALLOWED', 'POST required');
    }
    return errorReply(404, 'NOT_FOUND', 'Unknown database endpoint');
  } catch (caught) {
    // safe: SQLite constraint and syntax errors map to structured JSON responses without crashing the host
    const mapped = formatSqliteError(caught);
    return errorReply(mapped.status, mapped.code, mapped.message);
  }
}
