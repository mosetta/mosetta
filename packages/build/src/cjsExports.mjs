import { path } from './nodeApi.mjs';
import { parse, init } from 'cjs-module-lexer';

// the lexer's wasm is embedded in the package as base64 (no fetch, no file) — init is one-shot and lazy
let ready = null;
function ensureLexer() {
  if (!ready) ready = init();
  return ready;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// `default` — arrives separately via the facade; `__esModule` is an interop MARKER, not an
// export: it is set non-enumerable (`Object.defineProperty`), so the old runtime walk never saw it.
const NOT_AN_EXPORT = new Set(['default', '__esModule']);
const LEXABLE_EXT = new Set(['.js', '.cjs']);
const MAX_REEXPORT_DEPTH = 16;

/**
 * Named exports of a CJS module — by STATIC parsing.
 *
 * Needed by the dependency artifact's facade: a cross-artifact
 * `import { createContext } from 'react'` requires the artifact to serve REAL named exports —
 * default-based CJS interop loses them at artifact boundaries.
 *
 * The list used to be obtained by executing the module (`require(file)` + `Object.keys`).
 * Parsing the string instead of executing removes three things at once: running foreign code on
 * the build machine, depending on the node loader, and the last reason to keep `cjsNamedExports`
 * in the port — the function only needs `readFile` and `resolve`, so it lives OUTSIDE the port
 * and works with any implementation of it. The lexer is the same `cjs-module-lexer` node itself
 * uses to determine CJS named exports.
 *
 * Returns string[], or null when this is not parseable CJS (ESM, another extension, a syntax
 * error) — then rollup handles the module natively, as before.
 */
export async function cjsNamedExports(fileSystem, resolver, file, fromDir) {
  if (!LEXABLE_EXT.has(path.extname(file))) return null;
  await ensureLexer();

  const collected = new Set();
  const visited = new Set();

  // `module.exports = require('./cjs/react.production.js')` — the form half of real-world npm
  // lives in: the entry itself exports NOTHING, everything is in the re-export target.
  const walk = (target, dir, depth) => {
    if (depth > MAX_REEXPORT_DEPTH || visited.has(target)) return true;
    visited.add(target);

    let source;
    try {
      source = fileSystem.readFile(target, 'utf8');
    } catch {
      return false; // file missing / unreadable — treat the parse as failed
    }

    let parsed;
    try {
      parsed = parse(source, target);
    } catch {
      return false; // ESM syntax or broken CJS — let rollup decide on its own
    }

    for (const name of parsed.exports) {
      if (!NOT_AN_EXPORT.has(name) && IDENTIFIER.test(name)) collected.add(name);
    }

    const nextDir = path.dirname(target);
    for (const specifier of parsed.reexports) {
      let resolved;
      try {
        resolved = resolver.resolve(specifier, nextDir);
      } catch {
        continue; // unresolvable re-export (conditional/optional) — simply adds no names
      }
      if (!LEXABLE_EXT.has(path.extname(resolved))) continue;
      if (!walk(resolved, nextDir, depth + 1)) return false;
    }
    return true;
  };

  return walk(file, fromDir, 0) ? [...collected] : null;
}
