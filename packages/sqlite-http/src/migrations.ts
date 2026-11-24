// Portable SQLite script splitter and idempotent migration runner.
// Handles multi-statement SQLite DDL including CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;
// blocks, nested CASE ... END expressions, line/block comments, and quoted literals/identifiers.
import type { IMigration, ISqlDatabase } from './types';

export interface IApplyMigrationsOptions {
  /** Migration ledger table name (defaults to `_mosetta_migrations`). */
  readonly tableName?: string;
  /** Clock returning an ISO 8601 timestamp string (defaults to `() => new Date().toISOString()`). */
  readonly now?: () => string;
}

const SAFE_TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isWordChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95; // _
};

const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

/**
 * Advances past a quoted literal or identifier (`'...'`, `"..."`, `` `...` ``, or `[...]`).
 * Returns the index immediately after the closing delimiter (or `sql.length` if unterminated).
 */
function skipQuoted(sql: string, start: number, closeChar: string, doubledEscape: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === closeChar) {
      if (doubledEscape && sql[i + 1] === closeChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/**
 * Splits a SQLite script into executable statements without breaking inside string literals,
 * quoted identifiers, comments, or `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;` blocks.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let stmtStart = 0;
  let hasToken = false;
  let headWords: string[] = [];
  let isTrigger = false;
  let blockDepth = 0;

  const pushStatement = (endIndex: number): void => {
    if (hasToken) {
      const trimmed = sql.slice(stmtStart, endIndex).trim();
      if (trimmed.length > 0) statements.push(trimmed);
    }
    stmtStart = endIndex + 1;
    hasToken = false;
    headWords = [];
    isTrigger = false;
    blockDepth = 0;
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Line comment: `-- ... \n`
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }

    // Block comment: `/* ... */`
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = i < sql.length ? i + 2 : sql.length;
      continue;
    }

    // Quoted strings and identifiers
    if (ch === '\'' || ch === '"' || ch === '`') {
      hasToken = true;
      i = skipQuoted(sql, i, ch, true);
      continue;
    }
    if (ch === '[') {
      hasToken = true;
      i = skipQuoted(sql, i, ']', false);
      continue;
    }

    // Statement terminator when outside any trigger BEGIN...END block
    if (ch === ';') {
      if (blockDepth === 0) {
        pushStatement(i);
      }
      i += 1;
      continue;
    }

    // Unquoted keyword or identifier
    if (isWordChar(ch)) {
      const wordStart = i;
      while (i < sql.length && isWordChar(sql[i])) i += 1;
      const word = sql.slice(wordStart, i).toUpperCase();
      hasToken = true;

      if (headWords.length < 3) {
        headWords.push(word);
        if (
          headWords[0] === 'CREATE'
          && (headWords[1] === 'TRIGGER'
            || ((headWords[1] === 'TEMP' || headWords[1] === 'TEMPORARY') && headWords[2] === 'TRIGGER'))
        ) {
          isTrigger = true;
        }
      }

      if (isTrigger) {
        if (word === 'BEGIN' && blockDepth === 0) {
          blockDepth = 1;
        } else if (word === 'CASE' && blockDepth > 0) {
          blockDepth += 1;
        } else if (word === 'END' && blockDepth > 0) {
          blockDepth -= 1;
        }
      }
      continue;
    }

    hasToken = true;
    i += 1;
  }

  pushStatement(sql.length);
  return statements;
}

/**
 * Applies SQL migrations idempotently in order against any portable `ISqlDatabase`.
 * Each unapplied migration's statements and its ledger entry are committed in one atomic `batch()`.
 * Returns the names of migrations applied during this call.
 */
export async function applySqlMigrations(
  db: ISqlDatabase,
  migrations: readonly IMigration[],
  options: IApplyMigrationsOptions = {},
): Promise<string[]> {
  const tableName = options.tableName ?? '_mosetta_migrations';
  if (!SAFE_TABLE_NAME_RE.test(tableName)) {
    throw new Error(`Invalid migration table name: ${tableName}`);
  }
  const now = options.now ?? (() => new Date().toISOString());

  await db.prepare(
    `CREATE TABLE IF NOT EXISTS ${tableName} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`,
  ).run();

  const existing = await db.prepare(`SELECT name FROM ${tableName}`).all<{ name: string }>();
  const done = new Set(existing.results.map((row) => row.name));
  const applied: string[] = [];

  for (const step of migrations) {
    if (done.has(step.name)) continue;
    const statements = splitSqlStatements(step.sql).map((stmt) => db.prepare(stmt));
    statements.push(
      db.prepare(`INSERT INTO ${tableName} (name, applied_at) VALUES (?, ?)`).bind(step.name, now()),
    );
    await db.batch(statements);
    done.add(step.name);
    applied.push(step.name);
  }

  return applied;
}
