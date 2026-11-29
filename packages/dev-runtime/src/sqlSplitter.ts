// Standalone SQLite multi-statement script splitter supporting quotes, comments, and triggers.

interface ISqlSplitState {
  stmtStart: number;
  hasToken: boolean;
  headWords: string[];
  isTrigger: boolean;
  blockDepth: number;
}

const isWordChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95;
};

const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

function skipQuoted(sql: string, start: number, options: { readonly closeChar: string; readonly doubledEscape: boolean }): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === options.closeChar) {
      if (options.doubledEscape && sql[i + 1] === options.closeChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

function skipComment(sql: string, i: number): number | null {
  const ch = sql[i];
  const next = sql[i + 1];
  if (ch === '-' && next === '-') {
    let cursor = i + 2;
    while (cursor < sql.length && sql[cursor] !== '\n') cursor += 1;
    return cursor;
  }
  if (ch === '/' && next === '*') {
    let cursor = i + 2;
    while (cursor < sql.length && !(sql[cursor] === '*' && sql[cursor + 1] === '/')) cursor += 1;
    return cursor < sql.length ? cursor + 2 : sql.length;
  }
  return null;
}

function recordWord(word: string, state: ISqlSplitState): void {
  state.hasToken = true;
  if (state.headWords.length < 3) {
    state.headWords.push(word);
    if (
      state.headWords[0] === 'CREATE'
      && (state.headWords[1] === 'TRIGGER'
        || ((state.headWords[1] === 'TEMP' || state.headWords[1] === 'TEMPORARY') && state.headWords[2] === 'TRIGGER'))
    ) {
      state.isTrigger = true;
    }
  }
  if (!state.isTrigger) return;
  if (word === 'BEGIN' && state.blockDepth === 0) state.blockDepth = 1;
  else if (word === 'CASE' && state.blockDepth > 0) state.blockDepth += 1;
  else if (word === 'END' && state.blockDepth > 0) state.blockDepth -= 1;
}

function pushStatement(sql: string, endIndex: number, options: { readonly state: ISqlSplitState; readonly out: string[] }): void {
  const { state, out } = options;
  if (state.hasToken) {
    const trimmed = sql.slice(state.stmtStart, endIndex).trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  state.stmtStart = endIndex + 1;
  state.hasToken = false;
  state.headWords = [];
  state.isTrigger = false;
  state.blockDepth = 0;
}

/**
 * Splits a multi-statement SQLite script into standalone statements without splitting inside
 * quoted literals/identifiers, comments, or `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;` blocks.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const state: ISqlSplitState = { stmtStart: 0, hasToken: false, headWords: [], isTrigger: false, blockDepth: 0 };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    const afterComment = skipComment(sql, i);
    if (afterComment !== null) {
      i = afterComment;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      state.hasToken = true;
      i = skipQuoted(sql, i, { closeChar: ch, doubledEscape: true });
      continue;
    }
    if (ch === '[') {
      state.hasToken = true;
      i = skipQuoted(sql, i, { closeChar: ']', doubledEscape: false });
      continue;
    }
    if (ch === ';') {
      if (state.blockDepth === 0) pushStatement(sql, i, { state, out: statements });
      i += 1;
      continue;
    }
    if (isWordChar(ch)) {
      const wordStart = i;
      while (i < sql.length && isWordChar(sql[i])) i += 1;
      recordWord(sql.slice(wordStart, i).toUpperCase(), state);
      continue;
    }
    state.hasToken = true;
    i += 1;
  }

  pushStatement(sql, sql.length, { state, out: statements });
  return statements;
}
