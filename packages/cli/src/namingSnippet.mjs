import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const runtimeNamingPath = require.resolve('@mosetta/runtime/naming');
const namingRequire = createRequire(runtimeNamingPath);
const coreNamingPath = namingRequire.resolve('@mosetta/core/naming');
const NAMING_BODY = fs.readFileSync(coreNamingPath, 'utf8').replace(/^export\s+/gm, '');

/**
 * Pure browser-safe ES5/ES6 snippet exposing `@mosetta/core/naming` primitives plus
 * canonical resolver path helpers (`canonicalDepSpecifier`, `depAliasesOf`, `entityDirOf`,
 * `moduleJsPath`, `extractModuleMatch`) for inline HTML shells (`showcaseHtml.mjs`, `spaBuild.mjs`).
 */
export const EMBEDDED_NAMING_SCRIPT = `var __mNaming = (function () {
${NAMING_BODY}

function canonicalTileId(id) {
  if (typeof id !== 'string' || !id || isModuleUrl(id) || isDepId(id)) return id;
  var parsed = parseBlueprintRef(id);
  return parsed ? formatTileId(parsed) : id;
}

function entityDirOf(id) {
  if (isDepId(id)) {
    var cdn = depCdnPath(id);
    if (!cdn) return id;
    var slash = cdn.lastIndexOf('/');
    return slash >= 0 ? cdn.slice(0, slash) : cdn;
  }
  var tile = parseTileId(id) || parseBlueprintRef(id);
  if (!tile) return id;
  if (tile.facet === 'distribution') return tile.pkg + '@' + tile.version;
  return tile.pkg + '@' + tile.version + '/' + tile.tile;
}

function moduleJsPath(id) {
  if (isDepId(id)) return depCdnPath(id) || (id + '.js');
  return tileArtifactPath(id) || (canonicalTileId(id) + '.js');
}

function extractModuleMatch(url) {
  if (typeof url !== 'string' || !url) return null;
  var noQuery = url.split(/[?#]/, 1)[0];
  var prefixOrigin = '';
  var rawPath = noQuery;
  var schemeIdx = noQuery.indexOf('://');
  if (schemeIdx > 0) {
    var pathStart = noQuery.indexOf('/', schemeIdx + 3);
    if (pathStart < 0) return null;
    prefixOrigin = noQuery.slice(0, pathStart);
    rawPath = noQuery.slice(pathStart);
  }
  var hasLeadingSlash = Boolean(prefixOrigin) || rawPath.startsWith('/');
  var trimmed = rawPath.replace(/^\\/+/, '');
  if (!trimmed) return null;
  var rawSegs = trimmed.split('/');
  var segs = [];
  for (var idx = 0; idx < rawSegs.length; idx++) {
    try {
      var dec = decodeURIComponent(rawSegs[idx]);
      if (dec.indexOf('/') >= 0) return null;
      segs.push(dec);
    } catch (_e) {
      return null;
    }
  }
  var buildRoot = function (i) {
    var prefix = i > 0 ? rawSegs.slice(0, i).join('/') + '/' : '';
    if (prefixOrigin) return prefixOrigin + '/' + prefix;
    return hasLeadingSlash ? '/' + prefix : prefix;
  };
  var last = segs[segs.length - 1];
  for (var i = 0; i < segs.length; i++) {
    if (segs[i] === 'deps' && i + 1 < segs.length) {
      var parsedDep = parseDepArtifactPath(segs.slice(i).join('/'));
      if (parsedDep && (parsedDep.ext === 'js' || parsedDep.ext === 'mjs')) {
        return { id: parsedDep.id, root: buildRoot(i) };
      }
    }
    if (last.endsWith('.js')) {
      var minSegs = segs[i].startsWith('@') ? 4 : 3;
      if (segs.length - i >= minSegs) {
        var parsedTile = parseTileArtifactPath(segs.slice(i).join('/'));
        if (parsedTile && parsedTile.ext === 'js') {
          return { id: parsedTile.id, root: buildRoot(i) };
        }
      }
    }
  }
  return null;
}

return {
  isModuleUrl: isModuleUrl,
  isDepId: isDepId,
  parseDepId: parseDepId,
  formatDepId: formatDepId,
  depCdnPath: depCdnPath,
  parseDepArtifactPath: parseDepArtifactPath,
  parseBlueprintRef: parseBlueprintRef,
  formatTileId: formatTileId,
  parseTileId: parseTileId,
  cssScopeClass: cssScopeClass,
  tileBaseOf: tileBaseOf,
  tileCssFilename: tileCssFilename,
  tileArtifactFilename: tileArtifactFilename,
  tileArtifactPath: tileArtifactPath,
  entityArtifactPath: entityArtifactPath,
  parseTileArtifactPath: parseTileArtifactPath,
  canonicalDepSpecifier: canonicalDepSpecifier,
  canonicalTileId: canonicalTileId,
  depAliasesOf: depAliasesOf,
  entityDirOf: entityDirOf,
  moduleJsPath: moduleJsPath,
  extractModuleMatch: extractModuleMatch,
};
})();`;
