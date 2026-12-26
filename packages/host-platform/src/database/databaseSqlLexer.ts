// Zero-dependency SQLite lexer and read-only SQL validator for Workbench Database queries.

export const MAX_READ_ONLY_SQL_LENGTH = 16_384;

export type TReadOnlySqlKind = 'select' | 'with' | 'explain' | 'pragma';

export type TReadOnlySqlErrorCode
  = | 'EMPTY_QUERY'
    | 'QUERY_TOO_LARGE'
    | 'INVALID_SQL'
    | 'MULTI_STATEMENT_NOT_ALLOWED'
    | 'READ_ONLY_VIOLATION';

export type TReadOnlySqlResult
  = | {
    readonly ok: true;
    readonly kind: TReadOnlySqlKind;
    readonly sql: string;
    readonly wrappable: boolean;
  }
  | {
    readonly ok: false;
    readonly code: TReadOnlySqlErrorCode;
    readonly message: string;
  };

export type TSqlTokenKind
  = | 'word'
    | 'string'
    | 'quoted-ident'
    | 'semicolon'
    | 'equals'
    | 'punct'
    | 'other';

export interface ISqlToken {
  readonly kind: TSqlTokenKind;
  readonly text: string;
  readonly upper: string;
  readonly start: number;
  readonly end: number;
}

export type TSqlLexResult
  = | { readonly ok: true; readonly tokens: readonly ISqlToken[] }
    | { readonly ok: false; readonly code: TReadOnlySqlErrorCode; readonly message: string };

const ALLOWED_LEADING_KEYWORDS = new Set(['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA']);

const ALLOWED_READ_ONLY_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'INDEX_LIST',
  'INDEX_INFO',
  'FOREIGN_KEY_LIST',
  'TABLE_LIST',
]);

// Keywords that can mutate schema/data, manage transactions, or load extensions.
const FORBIDDEN_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'DROP',
  'ALTER',
  'CREATE',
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
]);

const PUNCT_CHARS = new Set(['(', ')', ',', '.']);

function isWordStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

function scanQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

function scanBracketIdent(sql: string, start: number): number {
  const close = sql.indexOf(']', start + 1);
  return close < 0 ? -1 : close + 1;
}

function scanComment(sql: string, start: number): number | 'unterminated' {
  if (sql[start] === '-' && sql[start + 1] === '-') {
    const nl = sql.indexOf('\n', start + 2);
    return nl < 0 ? sql.length : nl + 1;
  }
  if (sql[start] === '/' && sql[start + 1] === '*') {
    const close = sql.indexOf('*/', start + 2);
    return close < 0 ? 'unterminated' : close + 2;
  }
  return -1;
}

function nextQuotedToken(sql: string, pos: number): { readonly token: ISqlToken; readonly next: number } | string | null {
  const ch = sql[pos];
  if ((ch === 'x' || ch === 'X') && sql[pos + 1] === '\'') {
    const end = scanQuoted(sql, pos + 1, '\'');
    if (end < 0) return 'Unterminated blob literal in SQL query';
    const text = sql.slice(pos, end);
    return { token: { kind: 'string', text, upper: text.toUpperCase(), start: pos, end }, next: end };
  }
  if (ch === '\'' || ch === '"' || ch === '`') {
    const end = scanQuoted(sql, pos, ch);
    if (end < 0) return ch === '\'' ? 'Unterminated string literal in SQL query' : 'Unterminated quoted identifier in SQL query';
    const text = sql.slice(pos, end);
    const kind: TSqlTokenKind = ch === '\'' ? 'string' : 'quoted-ident';
    return { token: { kind, text, upper: text.toUpperCase(), start: pos, end }, next: end };
  }
  if (ch === '[') {
    const end = scanBracketIdent(sql, pos);
    if (end < 0) return 'Unterminated bracketed identifier in SQL query';
    const text = sql.slice(pos, end);
    return { token: { kind: 'quoted-ident', text, upper: text.toUpperCase(), start: pos, end }, next: end };
  }
  return null;
}

function nextSimpleToken(sql: string, pos: number): { readonly token: ISqlToken; readonly next: number } {
  const ch = sql[pos];
  if (isWordStart(ch)) {
    let end = pos + 1;
    while (end < sql.length && isWordPart(sql[end])) end += 1;
    const text = sql.slice(pos, end);
    return { token: { kind: 'word', text, upper: text.toUpperCase(), start: pos, end }, next: end };
  }
  if (ch === ';') return { token: { kind: 'semicolon', text: ';', upper: ';', start: pos, end: pos + 1 }, next: pos + 1 };
  if (ch === '=') return { token: { kind: 'equals', text: '=', upper: '=', start: pos, end: pos + 1 }, next: pos + 1 };
  if (PUNCT_CHARS.has(ch)) return { token: { kind: 'punct', text: ch, upper: ch, start: pos, end: pos + 1 }, next: pos + 1 };
  return { token: { kind: 'other', text: ch, upper: ch.toUpperCase(), start: pos, end: pos + 1 }, next: pos + 1 };
}

/** Tokenizes SQLite SQL while stripping whitespace/comments and rejecting malformed quotes/comments. */
export function tokenizeSql(sql: string): TSqlLexResult {
  if (sql.includes('\0')) {
    return { ok: false, code: 'INVALID_SQL', message: 'SQL query cannot contain NUL bytes' };
  }
  const tokens: ISqlToken[] = [];
  let pos = 0;
  while (pos < sql.length) {
    if (/\s/.test(sql[pos])) {
      pos += 1;
      continue;
    }
    const commentEnd = scanComment(sql, pos);
    if (commentEnd === 'unterminated') {
      return { ok: false, code: 'INVALID_SQL', message: 'Unterminated block comment in SQL query' };
    }
    if (commentEnd >= 0) {
      pos = commentEnd;
      continue;
    }
    const quoted = nextQuotedToken(sql, pos);
    if (typeof quoted === 'string') return { ok: false, code: 'INVALID_SQL', message: quoted };
    if (quoted) {
      tokens.push(quoted.token);
      pos = quoted.next;
      continue;
    }
    const simple = nextSimpleToken(sql, pos);
    tokens.push(simple.token);
    pos = simple.next;
  }
  return { ok: true, tokens };
}

function validatePragmaTokens(tokens: readonly ISqlToken[]): TReadOnlySqlResult | null {
  const name = tokens[1];
  if (!name || name.kind !== 'word' || !ALLOWED_READ_ONLY_PRAGMAS.has(name.upper)) {
    return {
      ok: false,
      code: 'READ_ONLY_VIOLATION',
      message: 'Only read-only inspection PRAGMA statements (table_info, table_xinfo, index_list, index_info, foreign_key_list, table_list) are allowed',
    };
  }
  if (tokens.some((tok) => tok.kind === 'equals' || (tok.kind === 'punct' && tok.text === '.'))) {
    return { ok: false, code: 'READ_ONLY_VIOLATION', message: 'Mutating or schema-qualified PRAGMA statements are not permitted' };
  }
  const rest = tokens.slice(2);
  if (rest.length === 0) {
    return name.upper === 'TABLE_LIST'
      ? null
      : { ok: false, code: 'INVALID_SQL', message: `PRAGMA ${name.text} requires a table or index argument` };
  }
  const validCall = rest.length === 3
    && rest[0].kind === 'punct' && rest[0].text === '('
    && (rest[1].kind === 'word' || rest[1].kind === 'quoted-ident' || rest[1].kind === 'string')
    && rest[2].kind === 'punct' && rest[2].text === ')';
  if (!validCall) {
    return { ok: false, code: 'INVALID_SQL', message: `PRAGMA ${name.text} expects a single identifier or string argument` };
  }
  return null;
}

function validateExplainTokens(tokens: readonly ISqlToken[]): TReadOnlySqlResult | null {
  let idx = 1;
  if (tokens[idx]?.kind === 'word' && tokens[idx].upper === 'QUERY'
    && tokens[idx + 1]?.kind === 'word' && tokens[idx + 1].upper === 'PLAN') {
    idx += 2;
  }
  const target = tokens[idx];
  if (!target || target.kind !== 'word' || (target.upper !== 'SELECT' && target.upper !== 'WITH')) {
    return { ok: false, code: 'READ_ONLY_VIOLATION', message: 'EXPLAIN may only inspect SELECT or WITH ... SELECT statements' };
  }
  return null;
}

function validateStatementBody(tokens: readonly ISqlToken[]): TReadOnlySqlResult | null {
  const first = tokens[0];
  if (first.kind !== 'word' || !ALLOWED_LEADING_KEYWORDS.has(first.upper)) {
    return {
      ok: false,
      code: 'READ_ONLY_VIOLATION',
      message: 'Only read-only SELECT, WITH ... SELECT, EXPLAIN, or inspection PRAGMA queries are allowed',
    };
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== 'word') continue;
    if (FORBIDDEN_KEYWORDS.has(tok.upper) || (i > 0 && tok.upper === 'PRAGMA')) {
      return { ok: false, code: 'READ_ONLY_VIOLATION', message: `Keyword "${tok.upper}" is not permitted in read-only SQL mode` };
    }
  }
  if (first.upper === 'WITH' && !tokens.some((tok) => tok.kind === 'word' && tok.upper === 'SELECT')) {
    return { ok: false, code: 'READ_ONLY_VIOLATION', message: 'WITH queries must end in a read-only SELECT statement' };
  }
  if (first.upper === 'PRAGMA') return validatePragmaTokens(tokens);
  if (first.upper === 'EXPLAIN') return validateExplainTokens(tokens);
  return null;
}

/** Validates a user SQL query for strict single-statement read-only execution. */
export function validateReadOnlySql(rawSql: string): TReadOnlySqlResult {
  if (rawSql.length > MAX_READ_ONLY_SQL_LENGTH) {
    return { ok: false, code: 'QUERY_TOO_LARGE', message: `SQL query exceeds the ${MAX_READ_ONLY_SQL_LENGTH}-character limit` };
  }
  const lexed = tokenizeSql(rawSql);
  if (!lexed.ok) return lexed;
  const { tokens } = lexed;
  if (tokens.length === 0) {
    return { ok: false, code: 'EMPTY_QUERY', message: 'Enter a read-only SQL query to run' };
  }
  const semiIdx = tokens.findIndex((tok) => tok.kind === 'semicolon');
  if (semiIdx >= 0 && semiIdx < tokens.length - 1) {
    return { ok: false, code: 'MULTI_STATEMENT_NOT_ALLOWED', message: 'Multiple SQL statements separated by ";" are not allowed' };
  }
  const bodyTokens = semiIdx === tokens.length - 1 ? tokens.slice(0, -1) : tokens;
  if (bodyTokens.length === 0) {
    return { ok: false, code: 'EMPTY_QUERY', message: 'Enter a read-only SQL query to run' };
  }
  const rejected = validateStatementBody(bodyTokens);
  if (rejected) return rejected;
  const cleaned = (semiIdx === tokens.length - 1 ? rawSql.slice(0, tokens[semiIdx].start) : rawSql).trim();
  const kind = bodyTokens[0].upper.toLowerCase() as TReadOnlySqlKind;
  return { ok: true, kind, sql: cleaned, wrappable: kind === 'select' || kind === 'with' };
}
