import { path } from './nodeApi.mjs';

/**
 * Normalize `sources` entries in an esbuild-emitted sourcemap so every path is relative to
 * `sourceBase` with forward slashes, independent of `process.cwd()`, OS path separators, or
 * virtual outdir. `sourcesContent` is inlined into the map, so `sources` serves as a stable
 * devtools label and matches identically between native esbuild and esbuild-wasm.
 */
export function normalizeSourcemap(mapText, sourceBase) {
  if (!mapText || !sourceBase) return mapText;
  try {
    const parsed = JSON.parse(mapText);
    if (!Array.isArray(parsed.sources)) return mapText;
    parsed.sources = parsed.sources.map((src) => {
      if (typeof src !== 'string' || !src) return src;
      // Preserve virtual plugin namespaces (`mosetta-asset:...`, `<stdin>`)
      if (src.startsWith('<') || /^[a-z][a-z0-9+.-]*:/i.test(src)) return src;
      const abs = path.isAbsolute(src) ? src : path.resolve(sourceBase, src);
      return path.relative(sourceBase, abs).split(path.sep).join('/');
    });
    return JSON.stringify(parsed);
  } catch {
    return mapText;
  }
}
