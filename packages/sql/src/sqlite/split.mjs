// SQLite script boundaries, parameter indexes and DML keywords must all skip the
// same comments, literals and quoted identifiers. Keep comments in the output.
function* tokens(sql) {
  const pattern = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\?\d*|[\w$\u0080-\uFFFF]+|\S/g;
  for (const match of sql.matchAll(pattern)) {
    const text = match[0];
    if (text.startsWith('--') || text.startsWith('/*')) continue;
    yield [text.toUpperCase(), match.index];
  }
}

export function splitSqlStatements(sql) {
  const out = [];
  let start = 0;
  let head = [];
  let depth = 0;
  let trigger = false;
  for (const [word, index] of tokens(sql)) {
    if (word === ';') {
      if (depth) continue;
      if (head.length) out.push(sql.slice(start, index).trim());
      start = index + 1;
      head = [];
      trigger = false;
      continue;
    }
    if (head.length < 3) {
      head.push(word);
      trigger ||= /^CREATE (?:(?:TEMP|TEMPORARY) )?TRIGGER$/.test(head.join(' '));
    }
    if (!trigger) continue;
    if (word === 'BEGIN' && !depth) depth = 1;
    else if (word === 'CASE' && depth) depth++;
    else if (word === 'END' && depth) depth--;
  }
  if (head.length) out.push(sql.slice(start).trim());
  return out;
}

// node:sqlite binds missing positional arguments to NULL. Match libSQL's
// rejection instead, including the SQLite ?NNN form.
export function statementInfo(sql, count) {
  let parameters = 0;
  let command;
  let depth = 0;
  for (const [word] of tokens(sql)) {
    if (word.startsWith('?')) parameters = word === '?' ? parameters + 1 : Math.max(parameters, Number(word.slice(1)));
    if (word === ':' || word === '@' || word.startsWith('$')) throw new TypeError('Expected positional SQL parameters');
    if (!command || (command === 'WITH' && !depth && /^(INSERT|REPLACE|SELECT|UPDATE|DELETE)$/.test(word))) command = word;
    if (word === '(') depth++;
    if (word === ')') depth--;
  }
  if (parameters !== count) throw new TypeError('Arguments do not match SQL parameters');
  return command === 'INSERT' || command === 'REPLACE';
}
