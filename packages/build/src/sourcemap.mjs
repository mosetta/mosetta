import { path } from './nodeApi.mjs';

const drive = /^[a-z]:[\\/]/i;
const virtual = /^[a-z][a-z0-9+.-]*:/i;

/** These are labels for embedded sources, never filesystem paths to open. */
function sourceLabel(source, base, index) {
  if (typeof source !== 'string' || !source || source.startsWith('<')) return source;
  if (virtual.test(source) && !drive.test(source)) {
    if (!source.startsWith('file:///')) return source;
    source = source.slice('file://'.length).replace(/^\/([a-z]:\/)/i, '$1');
  }
  const paths = drive.test(base) || drive.test(source) ? path.win32 : path;
  const relative = paths.relative(base, paths.resolve(base, source)).replaceAll('\\', '/');
  // pnpm and symlink resolution can expose the store, checkout and home directory.
  const label = '/' + relative;
  const dep = label.lastIndexOf('/node_modules/');
  if (dep !== -1) return label.slice(dep + 1);
  if (!relative.startsWith('../') && !paths.isAbsolute(relative)) return relative;
  // Keep workspace source locations useful, but drop the checkout prefix.
  const workspace = label.lastIndexOf('/packages/');
  if (workspace !== -1) return label.slice(workspace + 1);
  return `external/${index}/${paths.basename(relative)}`;
}

/** Preserve source indices, mappings and embedded text. Distinct copies of a dependency
 * can have the same package-relative name, so disambiguate them in source order. */
export function normalizeSourcemap(mapText, sourceBase) {
  if (!mapText || !sourceBase) return mapText;
  let parsed;
  try {
    parsed = JSON.parse(mapText);
  } catch {
    return mapText;
  }
  if (!Array.isArray(parsed?.sources)) return mapText;
  const labels = new Set();
  parsed.sources = parsed.sources.map((source, index) => {
    let label = sourceLabel(source, sourceBase, index);
    if (typeof label !== 'string') return label;
    while (labels.has(label)) label = `copies/${index}/${label}`;
    labels.add(label);
    return label;
  });
  return JSON.stringify(parsed);
}
