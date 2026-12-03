// Canonical module-name encoding: <pkg>@<ver>/<tile>/<facet> and deps/<spec>@<ver>
// Pure naming primitives live in @mosetta/core/naming (re-exported via @mosetta/runtime/naming).
import {
  DISTRIBUTION_TILE_NAME,
  TILE_FACETS,
  canonicalDepSpecifier,
  cssScopeClass,
  depAliasesOf,
  depCdnPath,
  entityArtifactPath,
  formatBlueprintRef,
  formatDepId,
  formatDistributionId,
  formatDraftId,
  formatPrefabRef,
  formatTileId,
  isDepId,
  isModuleUrl,
  isValidPackageName,
  packageOfId,
  parseBlueprintRef,
  parseDepArtifactPath,
  parseDepId,
  parseDraftId,
  parsePackageName,
  parsePrefabRef,
  parseTileArtifactPath,
  parseTileId,
  tileArtifactFilename,
  tileArtifactPath,
  tileBaseOf,
  tileCssFilename,
} from '@mosetta/runtime/naming';

export {
  DISTRIBUTION_TILE_NAME,
  TILE_FACETS,
  canonicalDepSpecifier,
  cssScopeClass,
  depAliasesOf,
  depCdnPath,
  entityArtifactPath,
  formatBlueprintRef,
  formatDepId,
  formatDistributionId,
  formatDraftId,
  formatPrefabRef,
  formatTileId,
  isDepId,
  isModuleUrl,
  isValidPackageName,
  packageOfId,
  parseBlueprintRef,
  parseDepArtifactPath,
  parseDepId,
  parseDraftId,
  parsePackageName,
  parsePrefabRef,
  parseTileArtifactPath,
  parseTileId,
  tileArtifactFilename,
  tileArtifactPath,
  tileBaseOf,
  tileCssFilename,
};

export const tileScopeClass = cssScopeClass;

export function fullTileName({ namespace, type, name, version }) {
  if (type === 'distribution') return formatDistributionId(namespace, version);
  return formatTileId({ pkg: namespace, version, tile: name, facet: type });
}

/** Directory prefix inside public/ or private/ for a tile, distribution, or dep ID. */
export function entityDirOf(id) {
  if (isDepId(id)) {
    const dep = parseDepId(id);
    return dep ? `deps/${dep.pkg}@${dep.version}` : null;
  }
  const parsed = parseTileId(id);
  if (!parsed) return null;
  if (parsed.facet === 'distribution') return `${parsed.pkg}@${parsed.version}`;
  return `${parsed.pkg}@${parsed.version}/${parsed.tile}`;
}

/** Relative artifact key inside public/ or private/ for a tile, distribution, or dep ID. */
export function artifactKeyOf(id, ext) {
  if (isDepId(id)) return entityArtifactPath(id, ext);
  const parsed = parseTileId(id);
  return parsed ? tileArtifactPath(parsed, ext) : null;
}
