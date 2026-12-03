import {
  PACKAGE_NAME_RE,
  formatBlueprintRef,
  formatPrefabRef,
  formatTileId,
  isValidPackageName,
} from '@mosetta/core/naming';

export { PACKAGE_NAME_RE };

/** Tile names follow lowerCamelCase and match the build discovery rule. */
export const TILE_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

/** Release versions use plain X.Y.Z semver without pre-release suffixes. */
export const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;

export type TTileFacetType = 'component' | 'server' | 'script' | 'prefab';

export type TValidateTileNameResult
  = | { readonly ok: true; readonly name: string }
    | { readonly ok: false; readonly error: string };

export type TValidatePackageNameResult
  = | { readonly ok: true; readonly name: string }
    | { readonly ok: false; readonly error: string };

export interface ITileReferenceParts {
  readonly pkg: string;
  readonly type: TTileFacetType;
  readonly name: string;
  readonly version?: string;
}

/** Naming, validation, and canonical reference helpers shared across scaffolders. */
export class ScaffoldNames {
  static readonly TILE_NAME_RE = TILE_NAME_RE;

  static readonly PACKAGE_NAME_RE = PACKAGE_NAME_RE;

  static readonly RELEASE_VERSION_RE = RELEASE_VERSION_RE;

  static validateTileName(name: string): TValidateTileNameResult {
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

  static validatePackageName(name: string): TValidatePackageNameResult {
    if (typeof name !== 'string' || name.trim().length === 0) {
      return { ok: false, error: 'Package name must be a non-empty npm package name (e.g. "acme-site" or "@acme/site").' };
    }
    const trimmed = name.trim();
    if (!isValidPackageName(trimmed)) {
      return {
        ok: false,
        error: `Invalid package name "${name}": must be a valid lowercase npm package name (e.g. "acme-site" or "@acme/site").`,
      };
    }
    return { ok: true, name: trimmed };
  }

  static toPascalCase(name: string): string {
    return name
      .split(/[-_\s]+/)
      .filter((segment) => segment.length > 0)
      .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
      .join('');
  }

  static toKebabCase(name: string): string {
    return name
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/[_\s]+/g, '-')
      .toLowerCase();
  }

  static formatTileReference(parts: ITileReferenceParts): string {
    const version = parts.version ?? '0.0.1';
    if (parts.type === 'prefab' || version === 'live') {
      return formatPrefabRef(parts.pkg, parts.name);
    }
    if (parts.type === 'component') {
      return formatBlueprintRef({ pkg: parts.pkg, tile: parts.name, version });
    }
    return formatTileId({
      pkg: parts.pkg,
      version,
      tile: parts.name,
      facet: parts.type,
    });
  }
}
