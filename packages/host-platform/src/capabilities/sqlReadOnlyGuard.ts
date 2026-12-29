// Strict SQL read-only guard and lazy per-palette database grant wrapper (1 palette = 1 lazy DB).
import type { IDatabaseRpc, IDatabaseStatement } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { tokenizeSql } from '../database/databaseSqlLexer';
import type { ISqlToken } from '../database/databaseSqlLexer';
import { HostPlatformError } from '../errors';
import { paletteDatabaseId } from '../host/paletteService';

// Scalar/settings PRAGMAs that are strictly read-only ONLY with zero arguments.
// Passing `PRAGMA <name>(<value>)` in SQLite is equivalent to `PRAGMA <name> = <value>` and mutates the DB.
const NO_ARG_READ_PRAGMAS = new Set([
  'DATABASE_LIST',
  'COMPILE_OPTIONS',
  'ENCODING',
  'USER_VERSION',
  'SCHEMA_VERSION',
  'DATA_VERSION',
  'JOURNAL_MODE',
  'PAGE_SIZE',
  'PAGE_COUNT',
  'FREELIST_COUNT',
]);

// Inspection PRAGMAs whose parenthesized argument only scopes read-only metadata or integrity checks.
const INSPECTION_ARG_READ_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
]);

const CHECK_PRAGMAS = new Set(['INTEGRITY_CHECK', 'QUICK_CHECK']);

const FORBIDDEN_WRITE_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'TRANSACTION',
  'UPSERT',
  'RETURNING',
  'LOAD_EXTENSION',
  'PRAGMA',
]);

function isUnsignedIntegerTokens(tokens: readonly ISqlToken[]): boolean {
  return tokens.length > 0 && tokens.every((tok) => tok.kind === 'other' && tok.text >= '0' && tok.text <= '9');
}

function isValidInspectionPragmaArg(pragma: string, rest: readonly ISqlToken[]): boolean {
  if (rest.length === 0) return true;
  if (rest.length < 3) return false;
  if (rest[0].kind !== 'punct' || rest[0].text !== '(') return false;
  const last = rest[rest.length - 1];
  if (last.kind !== 'punct' || last.text !== ')') return false;
  const inner = rest.slice(1, -1);
  if (inner.length === 1 && (inner[0].kind === 'word' || inner[0].kind === 'quoted-ident' || inner[0].kind === 'string')) {
    return true;
  }
  return CHECK_PRAGMAS.has(pragma) && isUnsignedIntegerTokens(inner);
}

function isSafeReadPragma(tokens: readonly ISqlToken[]): boolean {
  let idx = 1;
  if (tokens[idx]?.kind === 'word' && tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1].text === '.') {
    idx += 2;
  }
  const name = tokens[idx];
  if (!name || name.kind !== 'word') return false;
  const rest = tokens.slice(idx + 1);
  if (NO_ARG_READ_PRAGMAS.has(name.upper)) return rest.length === 0;
  if (INSPECTION_ARG_READ_PRAGMAS.has(name.upper)) return isValidInspectionPragmaArg(name.upper, rest);
  return false;
}

function hasQueryTerminator(tokens: readonly ISqlToken[]): boolean {
  return tokens.some((tok) => tok.kind === 'word' && (tok.upper === 'SELECT' || tok.upper === 'VALUES'));
}

function isSafeExplain(tokens: readonly ISqlToken[]): boolean {
  let idx = 1;
  if (tokens[idx]?.kind === 'word' && tokens[idx].upper === 'QUERY'
    && tokens[idx + 1]?.kind === 'word' && tokens[idx + 1].upper === 'PLAN') {
    idx += 2;
  }
  const target = tokens[idx];
  if (!target || target.kind !== 'word') return false;
  if (target.upper === 'SELECT' || target.upper === 'VALUES') return true;
  if (target.upper === 'WITH') return hasQueryTerminator(tokens.slice(idx + 1));
  return false;
}

/** Returns true strictly for single-statement read-only SQLite queries (`SELECT`, `WITH ... SELECT`, `EXPLAIN`, safe `PRAGMA`). */
export function isReadOnlySql(sql: string): boolean {
  if (typeof sql !== 'string') return false;
  const lexed = tokenizeSql(sql);
  if (!lexed.ok || lexed.tokens.length === 0) return false;
  const { tokens } = lexed;
  const semiIdx = tokens.findIndex((tok) => tok.kind === 'semicolon');
  if (semiIdx >= 0 && semiIdx < tokens.length - 1) return false;
  const body = semiIdx === tokens.length - 1 ? tokens.slice(0, -1) : tokens;
  if (body.length === 0 || body[0].kind !== 'word') return false;
  const first = body[0].upper;
  if (first === 'PRAGMA') return isSafeReadPragma(body);
  if (body.some((tok) => tok.kind === 'word' && FORBIDDEN_WRITE_KEYWORDS.has(tok.upper))) return false;
  if (first === 'SELECT' || first === 'VALUES') return true;
  if (first === 'WITH') return hasQueryTerminator(body.slice(1));
  if (first === 'EXPLAIN') return isSafeExplain(body);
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
  if (!options.readOnly) return factory;
  return () => {
    const stub = factory() as IDatabaseRpc | null | undefined;
    return stub ? wrapReadOnlyDatabaseRpc(stub) : null;
  };
}
