/** Tile names follow lowerCamelCase and match the build discovery rule. */
export const TILE_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

/** Brand names are lowercase DNS-safe slugs between 2 and 48 characters. */
export const BRAND_NAME_RE = /^[a-z][a-z0-9-]{1,47}$/;

/** Release versions use plain X.Y.Z semver without pre-release suffixes. */
export const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;

export type TTileFacetType = 'component' | 'server' | 'script' | 'prefab';

export type TValidateTileNameResult
  = | { readonly ok: true; readonly name: string }
    | { readonly ok: false; readonly error: string };

export type TValidateBrandNameResult
  = | { readonly ok: true; readonly brand: string }
    | { readonly ok: false; readonly error: string };

export function validateTileName(name: string): TValidateTileNameResult {
  if (typeof name !== 'string' || name.length === 0) {
    return { ok: false, error: 'Tile name must be a non-empty lowerCamelCase string (e.g. "pricingCard").' };
  }
  if (!TILE_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `Invalid tile name "${name}": must start with a lowercase letter and contain only ASCII letters and digits (pattern ${TILE_NAME_RE.source}).`,
    };
  }
  return { ok: true, name };
}

export function validateBrandName(brand: string): TValidateBrandNameResult {
  if (typeof brand !== 'string' || brand.length === 0) {
    return { ok: false, error: 'Brand name must be a non-empty lowercase slug (e.g. "acme-site").' };
  }
  if (!BRAND_NAME_RE.test(brand)) {
    return {
      ok: false,
      error: `Invalid brand name "${brand}": must start with a lowercase letter, be 2-48 characters, and contain only lowercase letters, digits, and hyphens (pattern ${BRAND_NAME_RE.source}).`,
    };
  }
  return { ok: true, brand };
}

export function toPascalCase(name: string): string {
  return name
    .split(/[-_\s]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}

export function toKebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase();
}

export function normalizeVersion(version: string): string {
  return version.replace(/\./g, '_');
}

export function formatTileReference(
  brand: string,
  type: TTileFacetType,
  name: string,
  version = '0.0.1',
): string {
  return `_ns_${brand}_t_${type}_n_${name}_v_${normalizeVersion(version)}`;
}
