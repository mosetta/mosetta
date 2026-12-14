import {
  canonicalDepSpecifier,
  depCdnPath,
  formatDepId,
  formatTileId,
  isDepId,
  parseBlueprintRef,
  parseDepId,
} from './naming.js';
import type { ITileDescriptor } from './bootstrapCatalog';

export const withSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

/** Canonicalize a tile blueprint reference or leave dependency/opaque IDs untouched. */
export function canonicalCatalogId(id: string): string {
  if (isDepId(id)) return id;
  const parsed = parseBlueprintRef(id);
  return parsed ? formatTileId(parsed) : id;
}

/** Look up a catalog descriptor by exact ID, canonical tile ID, or dep alias sharing `depCdnPath`. */
export function lookupCatalogEntry(
  catalog: Readonly<Record<string, ITileDescriptor>>,
  id: string,
): ITileDescriptor | undefined {
  if (catalog[id]) return catalog[id];
  const cdn = depCdnPath(id);
  if (cdn) return Object.entries(catalog).find(([k]) => depCdnPath(k) === cdn)?.[1];
  return catalog[canonicalCatalogId(id)];
}

/**
 * Aligns a `deps/` ID to its exact `settings.versions.shared` specifier target (matching `resolver.js`
 * `applyPolicy` — never falling back from an unlisted subpath such as a CSS sheet to its root package).
 */
export function alignSharedDepId(id: string, versions: unknown): string {
  const shared = (
    versions as { readonly shared?: Readonly<Record<string, { readonly pin?: string; readonly version?: string }>> } | undefined
  )?.shared;
  if (!shared || !isDepId(id)) return id;
  const parsed = parseDepId(id);
  if (!parsed) return id;
  const canonicalSpec = canonicalDepSpecifier(parsed);
  for (const key of Object.keys(shared)) {
    const normKey = canonicalDepSpecifier(key);
    if (parsed.specifier !== key && canonicalSpec !== normKey) continue;
    const rule = shared[key];
    const version = rule?.pin || rule?.version;
    if (!version || version === parsed.version) return id;
    return formatDepId(parsed.specifier, version);
  }
  return id;
}

/** Merge a page's `providers` table (key → base) into the realm's table with absolute URLs. */
export function addSources(
  into: Record<string, string>,
  table: Record<string, string> | undefined,
  base: string,
): void {
  for (const [key, at] of Object.entries(table ?? {})) {
    if (typeof at === 'string' && at) into[key] = withSlash(new URL(at, base).href);
  }
}
