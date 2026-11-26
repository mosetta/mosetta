import { parse } from 'acorn';

/**
 * Rewrite every JS `ImportExpression` (`import(spec)`) in a bundled factory chunk to
 * `__meta.import(spec)` using a real JS AST (`acorn`).
 *
 * Fast-path: 99% of artifacts contain no `import(` substring and skip parsing completely (0 ms).
 * When present, only genuine `ImportExpression` AST nodes are rewritten — strings, comments and
 * property names are untouched, and every replacement stays on the same line (sourcemap line
 * numbers remain intact).
 */
export function rewriteDynamicImports(code) {
  if (!code.includes('import(') && !/\bimport\s*\(/.test(code)) return code;

  let ast;
  try {
    ast = parse(code, { ecmaVersion: 2022, sourceType: 'script', allowReturnOutsideFunction: true });
  } catch {
    // Fallback if a custom plugin emitted non-standard syntax; return untouched rather than corrupting.
    return code;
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

  if (!starts.length) return code;

  // Replace from back to front so earlier offsets stay valid.
  starts.sort((a, b) => b - a);
  let out = code;
  for (const pos of starts) {
    if (out.slice(pos, pos + 6) === 'import') {
      out = `${out.slice(0, pos)}__meta.import${out.slice(pos + 6)}`;
    }
  }
  return out;
}
