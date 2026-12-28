// Strict SQL read-only guard and lazy per-palette database grant wrapper (1 palette = 1 lazy DB).
import type { IDatabaseRpc, IDatabaseStatement } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { HostPlatformError } from '../errors';
import { paletteDatabaseId } from '../host/paletteService';

const READ_ONLY_FIRST_WORDS = new Set(['select', 'explain', 'values']);
const SAFE_READ_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'integrity_check',
  'quick_check',
  'encoding',
  'user_version',
  'schema_version',
  'data_version',
  'journal_mode',
  'page_size',
  'page_count',
  'freelist_count',
]);
const WRITE_KEYWORD_RE = /\b(?:insert|update|delete|replace|create|alter|drop|attach|detach|vacuum|reindex|begin|commit|rollback|savepoint|release)\b/i;

function stripLeadingCommentsAndSpace(sql: string): string {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    while (i < len && /\s/.test(sql[i])) i += 1;
    if (sql[i] === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) return '';
      i = end + 2;
      continue;
    }
    break;
  }
  return sql.slice(i).trim();
}

function stripQuotedAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) return '';
      i = end + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasMultipleStatements(stripped: string): boolean {
  const withoutTrailingSemi = stripped.replace(/;+\s*$/, '');
  return withoutTrailingSemi.includes(';');
}

function isSafeReadPragma(clean: string): boolean {
  const match = /^pragma\s+(?:[a-z0-9_]+\.)?([a-z0-9_]+)\s*(?:\([^)]*\))?\s*;?\s*$/i.exec(clean);
  if (!match) return false;
  return SAFE_READ_PRAGMAS.has(match[1].toLowerCase());
}

/** Returns true strictly for single-statement read-only SQLite queries (`SELECT`, `WITH ... SELECT`, `EXPLAIN`, safe `PRAGMA`). */
export function isReadOnlySql(sql: string): boolean {
  if (typeof sql !== 'string') return false;
  const trimmed = stripLeadingCommentsAndSpace(sql);
  if (!trimmed) return false;
  const stripped = stripQuotedAndComments(trimmed).trim();
  if (!stripped || hasMultipleStatements(stripped)) return false;
  const firstWord = /^([a-z]+)/i.exec(stripped)?.[1]?.toLowerCase() ?? '';
  if (firstWord === 'pragma') return isSafeReadPragma(stripped);
  if (WRITE_KEYWORD_RE.test(stripped)) return false;
  if (READ_ONLY_FIRST_WORDS.has(firstWord)) return true;
  if (firstWord === 'with') return /\bselect\b/i.test(stripped);
  return false;
}

/** Returns true when every statement in a batch is read-only. */
export function isStatementBatchReadOnly(statements: readonly IDatabaseStatement[]): boolean {
  return statements.every((stmt) => isReadOnlySql(stmt.sql));
}

function readOnlyDatabaseError(operation: string): HostPlatformError {
  return new HostPlatformError({
    appErrorType: 'DATABASE_READ_ONLY',
    status: 403,
    exposure: 'public',
    publicMessage: `Database write blocked (${operation}): only database.read is granted. Pass --remote-write for staging or --local-db for ephemeral local SQLite.`,
    message: `Database write blocked (${operation}): only database.read is granted`,
  });
}

/** Wraps an `IDatabaseRpc` stub so mutating queries, mutating batches, and migrations fail closed with 403 `DATABASE_READ_ONLY`. */
export function wrapReadOnlyDatabaseRpc(rpc: IDatabaseRpc): IDatabaseRpc {
  return {
    query(sql, params) {
      if (!isReadOnlySql(sql)) return Promise.reject(readOnlyDatabaseError('query'));
      return rpc.query(sql, params);
    },
    batch(statements) {
      if (!isStatementBatchReadOnly(statements)) return Promise.reject(readOnlyDatabaseError('batch'));
      return rpc.batch(statements);
    },
    migrate() {
      return Promise.reject(readOnlyDatabaseError('migrate'));
    },
  };
}

// Only host-created views carry these descriptors. A JSON object in request props
// must never be able to mint a grant or turn a read-only view into a writer.
interface IPaletteDatabaseScope {
  readonly projectId: string;
  readonly databaseId: string;
  readonly readOnly: boolean;
}
const databaseViews = new WeakMap<object, IPaletteDatabaseScope>();

/** Host adapters must preserve the restriction when crossing an isolate boundary. */
export function paletteDatabaseScope(view: object): IPaletteDatabaseScope | undefined {
  return databaseViews.get(view);
}

/** Builds a lazy per-palette `TDatabaseGrant` bound to `(projectId, packageName)` (never version). */
export async function lazyPaletteDatabaseGrant(options: {
  readonly projectId: string;
  readonly palette: string;
  readonly databaseGrant: (dbId: string, ctx?: IHostContext) => TDatabaseGrant | undefined;
  readonly ctx?: IHostContext;
  readonly readOnly: boolean;
}): Promise<TDatabaseGrant | null> {
  const dbId = await paletteDatabaseId({ projectId: options.projectId, palette: options.palette });
  const factory = options.databaseGrant(dbId, options.ctx);
  if (!factory) return null;
  const { projectId, readOnly } = options;
  return () => {
    const stub = factory() as IDatabaseRpc | null | undefined;
    if (!stub) return null;
    const view = readOnly ? wrapReadOnlyDatabaseRpc(stub) : stub;
    databaseViews.set(view, { databaseId: dbId, projectId, readOnly });
    return view;
  };
}
