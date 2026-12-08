// Pure static parser for the ServerAction & backend endpoint registry (@action-case, @action:<id>).

export const ACTION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
export const REQUIRED_CLASSES = ['auth', 'validation', 'happy', 'error'];

const ACTION_CASE_RE = /@action-case(?:\s+(\S+)(?:\s+\[([^\]]+)\])?(?:\s*(?:—|–|--|-|:)\s*(.*)|\s+(.*))?)?/;
const ACTION_SURFACE_NONE_RE = /@action-surface\s+none(?:\s*(?:—|–|--|-|:)\s*(.*)|\s+(.*))?/;
const TEST_REF_RE = /(?<![a-zA-Z0-9_-])@action:([a-z0-9._-]+)/g;
const DECORATOR_RE = /@(DiServerAction|DiServerStreamAction|DiServerEndpoint)\s*\(\s*([^,)\s]+)/g;

function extractCommentLines(source) {
  const results = [];
  let i = 0;
  let line = 1;
  const len = source.length;
  let state = 'code';
  let quote = '';

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'code') {
      if (ch === '\'' || ch === '"' || ch === '`') {
        state = 'string';
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        const startLine = line;
        i += 2;
        let text = '';
        while (i < len && source[i] !== '\n') {
          text += source[i];
          i += 1;
        }
        results.push({ line: startLine, text });
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        let currentLine = line;
        let buf = '';
        while (i < len) {
          if (source[i] === '*' && source[i + 1] === '/') {
            results.push({ line: currentLine, text: buf });
            i += 2;
            break;
          }
          if (source[i] === '\n') {
            results.push({ line: currentLine, text: buf });
            buf = '';
            line += 1;
            currentLine = line;
            i += 1;
            continue;
          }
          buf += source[i];
          i += 1;
        }
        continue;
      }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (state === 'string') {
      if (ch === '\\') {
        if (next === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      if (ch === quote) state = 'code';
      i += 1;
    }
  }

  return results;
}

function cleanCommentText(raw) {
  return raw.replace(/^\s*\*+\s?/, '').trim();
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

export function parseActionDeclarations(source, filePath) {
  const declarations = [];
  DECORATOR_RE.lastIndex = 0;
  let match;
  while ((match = DECORATOR_RE.exec(source)) !== null) {
    declarations.push({
      kind: match[1],
      token: match[2],
      file: filePath,
      line: lineNumberAt(source, match.index),
    });
  }
  return declarations;
}

export function parseActionTags(source, filePath) {
  const cases = [];
  const noneSurfaces = [];

  for (const entry of extractCommentLines(source)) {
    const text = cleanCommentText(entry.text);
    if (!text) continue;

    if (text.includes('@action-surface')) {
      const m = ACTION_SURFACE_NONE_RE.exec(text);
      if (m) {
        noneSurfaces.push({ file: filePath, line: entry.line, reason: (m[1] ?? m[2] ?? '').trim() });
      }
    }

    if (text.includes('@action-case')) {
      const m = ACTION_CASE_RE.exec(text);
      const id = m?.[1] ?? '';
      const rawClasses = (m?.[2] ?? '')
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      const description = (m?.[3] ?? m?.[4] ?? '').trim();
      cases.push({
        id,
        classes: rawClasses,
        description,
        file: filePath,
        line: entry.line,
      });
    }
  }

  return { cases, noneSurfaces };
}

export function extractActionIdsFromText(text) {
  if (typeof text !== 'string' || !text.includes('@action:')) return [];
  const ids = [];
  TEST_REF_RE.lastIndex = 0;
  let match;
  while ((match = TEST_REF_RE.exec(text)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

export function parseTestActionRefs(source, filePath, kind) {
  const refs = [];
  const lines = source.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    if (!lineText.includes('@action:')) continue;
    for (const id of extractActionIdsFromText(lineText)) {
      refs.push({ id, file: filePath, line: idx + 1, kind });
    }
  }
  return refs;
}
