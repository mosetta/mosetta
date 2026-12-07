// Pure comment and test tag parser for the UI scenario registry (@ui-surface, @ui-case, @ui:<id>).

export const SURFACE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
export const CASE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*){2,}$/;

const SURFACE_TAG_RE = /@ui-surface(?:\s+(\S+)(?:\s*(?:—|–|--|-|:)\s*(.*)|\s+(.*))?)?/;
const CASE_TAG_RE = /@ui-case(?:\s+(\S+)(?:\s+(\[browser\]))?(?:\s*(?:—|–|--|-|:)\s*(.*)|\s+(.*))?)?/;
const TEST_REF_RE = /(?<![a-zA-Z0-9_-])@ui:([a-z0-9._-]+)/g;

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

export function parseUiTags(source, filePath) {
  const surfaces = [];
  const noneSurfaces = [];
  const cases = [];

  for (const entry of extractCommentLines(source)) {
    const text = cleanCommentText(entry.text);
    if (!text) continue;

    if (text.includes('@ui-surface')) {
      const match = SURFACE_TAG_RE.exec(text);
      const id = match?.[1] ?? '';
      const description = (match?.[2] ?? match?.[3] ?? '').trim();
      if (id === 'none') {
        noneSurfaces.push({ file: filePath, line: entry.line, reason: description });
      } else {
        surfaces.push({ id, description, file: filePath, line: entry.line });
      }
    }

    if (text.includes('@ui-case')) {
      const match = CASE_TAG_RE.exec(text);
      const id = match?.[1] ?? '';
      const browser = Boolean(match?.[2]);
      const description = (match?.[3] ?? match?.[4] ?? '').trim();
      cases.push({ id, browser, description, file: filePath, line: entry.line });
    }
  }

  return { surfaces, noneSurfaces, cases };
}

export function extractUiIdsFromText(text) {
  if (typeof text !== 'string' || !text.includes('@ui:')) return [];
  const ids = [];
  TEST_REF_RE.lastIndex = 0;
  let match;
  while ((match = TEST_REF_RE.exec(text)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

export function parseTestUiRefs(source, filePath, kind) {
  const refs = [];
  const lines = source.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    if (!lineText.includes('@ui:')) continue;
    for (const id of extractUiIdsFromText(lineText)) {
      refs.push({ id, file: filePath, line: idx + 1, kind });
    }
  }
  return refs;
}
