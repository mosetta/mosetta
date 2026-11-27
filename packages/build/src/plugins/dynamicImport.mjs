import { parse } from 'acorn';

const PREFIX = '__meta.';
const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;

/** Decode one signed base64-VLQ integer starting at `index` in `str`. */
function decodeVlq(str, index) {
  let result = 0;
  let shift = 0;
  let i = index;
  while (i < str.length) {
    const digit = VLQ_LOOKUP[str.charCodeAt(i++)];
    if (digit < 0) break;
    result += (digit & 31) << shift;
    shift += 5;
    if ((digit & 32) === 0) break;
  }
  const neg = (result & 1) === 1;
  const value = result >> 1;
  return [neg ? -value : value, i];
}

/** Encode one signed integer as base64-VLQ. */
function encodeVlq(value) {
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

/**
 * Shift generated columns in a SourceMap v3 JSON string to account for fixed-length inline
 * insertions (`delta` UTF-16 code units) recorded in `editsByLine` (Map<0-based line, sorted 0-based cols>).
 * Only affected lines are decoded/re-encoded; all other lines and non-column segment fields pass through verbatim.
 *
 * @param {string | null} mapText
 * @param {Map<number, number[]>} editsByLine
 * @param {number} delta
 * @returns {string | null}
 */
export function shiftSourcemapColumns(mapText, editsByLine, delta) {
  if (!mapText || !editsByLine.size || !delta) return mapText;
  let parsed;
  try {
    parsed = JSON.parse(mapText);
  } catch {
    return mapText;
  }
  if (typeof parsed.mappings !== 'string' || !parsed.mappings) return mapText;

  const lines = parsed.mappings.split(';');
  for (const [line, cols] of editsByLine) {
    if (line >= lines.length || !lines[line]) continue;
    const segments = lines[line].split(',');
    let origCol = 0;
    let prevNewCol = 0;
    let editIdx = 0;
    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      if (!seg) continue;
      const [colDelta, restStart] = decodeVlq(seg, 0);
      origCol += colDelta;
      while (editIdx < cols.length && cols[editIdx] < origCol) editIdx++;
      const newCol = origCol + editIdx * delta;
      segments[s] = encodeVlq(newCol - prevNewCol) + seg.slice(restStart);
      prevNewCol = newCol;
    }
    lines[line] = segments.join(',');
  }
  parsed.mappings = lines.join(';');
  return JSON.stringify(parsed);
}

/** Map sorted ascending UTF-16 offsets in `code` to `Map<0-based line, 0-based cols[]>`. */
function offsetsToLineCols(code, sortedAsc) {
  const editsByLine = new Map();
  let line = 0;
  let lineStart = 0;
  let cursor = 0;
  for (const pos of sortedAsc) {
    while (cursor < pos) {
      if (code.charCodeAt(cursor) === 10) {
        line += 1;
        lineStart = cursor + 1;
      }
      cursor += 1;
    }
    let cols = editsByLine.get(line);
    if (!cols) {
      cols = [];
      editsByLine.set(line, cols);
    }
    cols.push(pos - lineStart);
  }
  return editsByLine;
}

/**
 * Rewrite every JS `ImportExpression` (`import(spec)`) in a bundled factory chunk to
 * `__meta.import(spec)` using a real JS AST (`acorn`), and shift generated columns in `mapText`
 * (when provided) so minified and non-minified sourcemaps remain column-accurate.
 *
 * Fast-path: 99% of artifacts contain no `import(` substring and skip parsing completely (0 ms).
 *
 * @param {string} code
 * @param {string | null} [mapText]
 * @returns {{ code: string; map: string | null }}
 */
export function rewriteDynamicImportsWithMap(code, mapText = null) {
  if (!code.includes('import(') && !/\bimport\s*\(/.test(code)) return { code, map: mapText };

  let ast;
  try {
    ast = parse(code, { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true });
  } catch {
    // Fallback if a custom plugin emitted non-standard syntax; return untouched rather than corrupting.
    return { code, map: mapText };
  }

  const starts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportExpression') {
      starts.push(node.start);
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        walk(value);
      }
    }
  };
  walk(ast);

  const validStarts = starts.filter((pos) => code.slice(pos, pos + 6) === 'import');
  if (!validStarts.length) return { code, map: mapText };

  validStarts.sort((a, b) => a - b);
  const editsByLine = mapText ? offsetsToLineCols(code, validStarts) : null;

  // Replace from back to front so earlier offsets stay valid.
  let out = code;
  for (let i = validStarts.length - 1; i >= 0; i--) {
    const pos = validStarts[i];
    out = `${out.slice(0, pos)}${PREFIX}${out.slice(pos)}`;
  }

  const map = editsByLine ? shiftSourcemapColumns(mapText, editsByLine, PREFIX.length) : mapText;
  return { code: out, map };
}

/** Convenience wrapper when no sourcemap needs adjustment. */
export function rewriteDynamicImports(code) {
  return rewriteDynamicImportsWithMap(code, null).code;
}
