// Zero-dependency canonical naming, IDs, and CSS scope helpers for Mosetta.
// Pure ESM, browser-safe, and runnable directly in plain Node.

export const PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/;

export const TILE_FACETS = new Set([
  'component',
  'editor',
  'server',
  'script',
  'styles',
  'settings',
  'events',
  'prefab',
  'ssr',
  'doc',
  'distribution',
]);

export const DISTRIBUTION_TILE_NAME = '__palette__';

const VERSION_RE = /^(?:live|[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const DRAFT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/** Parse an npm package name (`@scope/name` or `name`), returning null if invalid. */
export function parsePackageName(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 214) return null;
  if (input.includes('..') || input.endsWith('.')) return null;
  if (!PACKAGE_NAME_RE.test(input)) return null;
  if (input.startsWith('@')) {
    const slash = input.indexOf('/');
    return {
      scope: input.slice(0, slash),
      name: input.slice(slash + 1),
      full: input,
    };
  }
  return { scope: null, name: input, full: input };
}

/** Whether a string is a valid lowercase npm package name. */
export function isValidPackageName(input) {
  return parsePackageName(input) !== null;
}

function isValidVersion(version) {
  return typeof version === 'string' && version.length > 0 && !version.includes('..') && VERSION_RE.test(version);
}

const UNSAFE_PATH_CHARS_RE = /[\s\\?%#:*"<>|]/;

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

function isValidPathSegments(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (hasControlChar(value) || UNSAFE_PATH_CHARS_RE.test(value)) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || value.includes('..') || value.startsWith('@')) {
    return false;
  }
  return !value.split('/').some((seg) => seg.length === 0 || seg === '.' || seg === '..');
}

function splitPkgVersion(head) {
  if (typeof head !== 'string' || head.length === 0) return null;
  let at = -1;
  if (head.startsWith('@')) {
    const slash = head.indexOf('/');
    if (slash < 1) return null;
    at = head.indexOf('@', slash + 1);
  } else {
    at = head.indexOf('@');
  }
  if (at <= 0) return null;
  const pkg = head.slice(0, at);
  const version = head.slice(at + 1);
  if (!isValidPackageName(pkg) || !isValidVersion(version)) return null;
  return { pkg, version };
}

function splitHeadAndRest(input) {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (input.startsWith('@')) {
    const s1 = input.indexOf('/');
    if (s1 < 1) return null;
    const s2 = input.indexOf('/', s1 + 1);
    if (s2 < 0) return null;
    return { head: input.slice(0, s2), rest: input.slice(s2 + 1) };
  }
  const s1 = input.indexOf('/');
  if (s1 < 1) return null;
  return { head: input.slice(0, s1), rest: input.slice(s1 + 1) };
}

/** Format a canonical tile facet ID: `<pkg>@<ver>/<tile>/<facet>`. */
export function formatTileId({ pkg, version, tile, facet }) {
  return `${pkg}@${version}/${tile}/${facet}`;
}

/** Parse `<pkg>@<ver>/<tile>/<facet>`, returning null if malformed. */
export function parseTileId(id) {
  const split = splitHeadAndRest(id);
  if (!split) return null;
  const pv = splitPkgVersion(split.head);
  if (!pv) return null;
  const lastSlash = split.rest.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  const tile = split.rest.slice(0, lastSlash);
  const facet = split.rest.slice(lastSlash + 1);
  if (!isValidPathSegments(tile) || !TILE_FACETS.has(facet)) return null;
  return { pkg: pv.pkg, version: pv.version, tile, facet };
}

/** Format a canonical palette distribution ID: `<pkg>@<ver>/__palette__/distribution`. */
export function formatDistributionId(pkg, version) {
  return `${pkg}@${version}/${DISTRIBUTION_TILE_NAME}/distribution`;
}

/** Format a canonical npm dependency ID: `deps/<spec>@<ver>`. */
export function formatDepId(specifier, version) {
  const parts = String(specifier).split('/');
  const pkg = String(specifier).startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const subpath = String(specifier).slice(pkg.length + 1);
  return subpath ? `deps/${pkg}@${version}/${subpath}` : `deps/${pkg}@${version}`;
}

/** Parse `deps/<pkg>@<ver>(/<subpath>)?`, returning null if malformed. */
export function parseDepId(id) {
  if (typeof id !== 'string' || !id.startsWith('deps/')) return null;
  const body = id.slice(5);
  if (!body) return null;
  let head = body;
  let subpath = null;
  if (body.startsWith('@')) {
    const s1 = body.indexOf('/');
    if (s1 < 1) return null;
    const s2 = body.indexOf('/', s1 + 1);
    if (s2 >= 0) {
      head = body.slice(0, s2);
      subpath = body.slice(s2 + 1);
    }
  } else {
    const s1 = body.indexOf('/');
    if (s1 >= 0) {
      head = body.slice(0, s1);
      subpath = body.slice(s1 + 1);
    }
  }
  const pv = splitPkgVersion(head);
  if (!pv || pv.version === 'live') return null;
  if (subpath !== null && !isValidPathSegments(subpath)) return null;
  const specifier = subpath ? `${pv.pkg}/${subpath}` : pv.pkg;
  return { pkg: pv.pkg, version: pv.version, subpath, specifier };
}

/** Whether a string is a valid `deps/<spec>@<ver>` ID. */
export function isDepId(id) {
  return parseDepId(id) !== null;
}

/** Derive the CDN path for a dependency ID (`deps/<pkg>@<ver>/<pkgName>@<ver>.js` or `/<subpath>.js` / `.css` / `.mjs`). */
export function depCdnPath(dep) {
  const parsed = typeof dep === 'string' ? parseDepId(dep) : dep;
  if (!parsed || !parsed.pkg || !parsed.version) return null;
  const pkgInfo = parsePackageName(parsed.pkg);
  if (!pkgInfo) return null;
  const base = `deps/${parsed.pkg}@${parsed.version}`;
  if (!parsed.subpath) return `${base}/${pkgInfo.name}@${parsed.version}.js`;
  if (parsed.subpath.endsWith('.css') || parsed.subpath.endsWith('.js') || parsed.subpath.endsWith('.mjs')) {
    return `${base}/${parsed.subpath}`;
  }
  return `${base}/${parsed.subpath}.js`;
}

/** Reverse-parse `deps/<pkg>@<ver>/<pkgName>@<ver>.(js|json|js.map)` or subpath artifacts, returning null if malformed. */
export function parseDepArtifactPath(artifactPath) {
  if (typeof artifactPath !== 'string' || !artifactPath.startsWith('deps/')) return null;
  const body = artifactPath.slice(5);
  let cut = -1;
  if (body.startsWith('@')) {
    const s1 = body.indexOf('/');
    cut = s1 >= 1 ? body.indexOf('/', s1 + 1) : -1;
  } else {
    cut = body.indexOf('/');
  }
  if (cut < 1) return null;
  const head = body.slice(0, cut);
  const rest = body.slice(cut + 1);
  const baseDep = parseDepId(`deps/${head}`);
  if (!baseDep || !rest || !isValidPathSegments(rest)) return null;
  const pkgInfo = parsePackageName(baseDep.pkg);
  if (!pkgInfo) return null;
  const rootStem = `${pkgInfo.name}@${baseDep.version}`;
  if (rest === `${rootStem}.js` || rest === `${rootStem}.json` || rest === `${rootStem}.js.map`) {
    return {
      pkg: baseDep.pkg,
      version: baseDep.version,
      subpath: null,
      specifier: baseDep.pkg,
      id: `deps/${head}`,
      ext: rest.slice(rootStem.length + 1),
    };
  }
  let subpath = null;
  let ext = null;
  if (rest.endsWith('.css.json')) {
    subpath = rest.slice(0, -5);
    ext = 'json';
  } else if (rest.endsWith('.css')) {
    subpath = rest;
    ext = 'css';
  } else if (rest.endsWith('.mjs.json')) {
    subpath = rest.slice(0, -5);
    ext = 'json';
  } else if (rest.endsWith('.mjs.map')) {
    subpath = rest.slice(0, -4);
    ext = 'mjs.map';
  } else if (rest.endsWith('.mjs')) {
    subpath = rest;
    ext = 'mjs';
  } else if (rest.endsWith('.js.map')) {
    subpath = rest.slice(0, -7);
    ext = 'js.map';
  } else if (rest.endsWith('.js')) {
    subpath = rest.slice(0, -3);
    ext = 'js';
  } else if (rest.endsWith('.json')) {
    subpath = rest.slice(0, -5);
    ext = 'json';
  }
  if (!subpath || !ext) return null;
  if (subpath === '.mjs' || subpath.endsWith('/.mjs') || subpath === '.css' || subpath.endsWith('/.css')) return null;
  const subDep = parseDepId(`deps/${head}/${subpath}`);
  if (!subDep) return null;
  return {
    pkg: subDep.pkg,
    version: subDep.version,
    subpath: subDep.subpath,
    specifier: subDep.specifier,
    id: `deps/${head}/${subDep.subpath}`,
    ext,
  };
}

/** Normalize a dependency specifier, stripping trailing `.js` only on subpaths (never `/index` or bare package names like `highlight.js`). */
export function canonicalDepSpecifier(specifierOrParsed) {
  if (specifierOrParsed && typeof specifierOrParsed === 'object') {
    const { pkg, subpath, specifier } = specifierOrParsed;
    if (!subpath) return pkg;
    return subpath.endsWith('.js') && subpath.length > 3
      ? `${pkg}/${subpath.slice(0, -3)}`
      : (specifier ?? `${pkg}/${subpath}`);
  }
  const s = String(specifierOrParsed || '');
  if (!s) return s;
  let slash = -1;
  if (s.startsWith('@')) {
    const s1 = s.indexOf('/');
    if (s1 >= 1) slash = s.indexOf('/', s1 + 1);
  } else {
    slash = s.indexOf('/');
  }
  if (slash >= 0 && s.endsWith('.js') && s.length - slash - 1 > 3) {
    return s.slice(0, -3);
  }
  return s;
}

/** Return equivalent `deps/...` IDs sharing the same `depCdnPath`, with `id` first. */
export function depAliasesOf(id) {
  const parsed = parseDepId(id);
  if (!parsed) return [id];
  const out = [id];
  if (!parsed.subpath) return out;
  const base = `deps/${parsed.pkg}@${parsed.version}`;
  if (parsed.subpath.endsWith('.js')) {
    if (parsed.subpath.length > 3) out.push(`${base}/${parsed.subpath.slice(0, -3)}`);
  } else if (!parsed.subpath.endsWith('.mjs') && !parsed.subpath.endsWith('.css')) {
    out.push(`${base}/${parsed.subpath}.js`);
  }
  return out;
}

/** Format a blueprint tile reference (`<pkg>@<ver>/<tile>` when facet is component or omitted and last tile segment is not a facet name). */
export function formatBlueprintRef({ pkg, version, tile, facet }) {
  const lastSlash = tile.lastIndexOf('/');
  const lastSeg = lastSlash >= 0 ? tile.slice(lastSlash + 1) : tile;
  if ((!facet || facet === 'component') && !TILE_FACETS.has(lastSeg)) {
    return `${pkg}@${version}/${tile}`;
  }
  return `${pkg}@${version}/${tile}/${facet || 'component'}`;
}

/** Parse a blueprint tile reference (`<pkg>@<ver>/<tile>` or `<pkg>@<ver>/<tile>/<facet>`). */
export function parseBlueprintRef(ref) {
  const split = splitHeadAndRest(ref);
  if (!split) return null;
  const pv = splitPkgVersion(split.head);
  if (!pv) return null;
  const rest = split.rest;
  const lastSlash = rest.lastIndexOf('/');
  if (lastSlash > 0) {
    const lastSeg = rest.slice(lastSlash + 1);
    const tile = rest.slice(0, lastSlash);
    if (TILE_FACETS.has(lastSeg) && (lastSeg !== 'distribution' || tile === DISTRIBUTION_TILE_NAME)) {
      if (!isValidPathSegments(tile)) return null;
      return { pkg: pv.pkg, version: pv.version, tile, facet: lastSeg };
    }
  }
  if (!isValidPathSegments(rest)) return null;
  return { pkg: pv.pkg, version: pv.version, tile: rest, facet: 'component' };
}

/** Format a live prefab reference: `<pkg>@live/<name>/prefab`. */
export function formatPrefabRef(pkg, name) {
  return `${pkg}@live/${name}/prefab`;
}

/** Parse `<pkg>@live/<name>/prefab`, returning null if malformed. */
export function parsePrefabRef(ref) {
  const parsed = parseTileId(ref);
  if (!parsed || parsed.version !== 'live' || parsed.facet !== 'prefab') return null;
  return { pkg: parsed.pkg, name: parsed.tile };
}

/** Format a draft override key: `<pkg>:<draft>`. */
export function formatDraftId(pkg, draft) {
  return `${pkg}:${draft}`;
}

/** Parse `<pkg>:<draft>`, returning null if malformed. */
export function parseDraftId(id) {
  if (typeof id !== 'string') return null;
  const colon = id.indexOf(':');
  if (colon <= 0) return null;
  const pkg = id.slice(0, colon);
  const draft = id.slice(colon + 1);
  if (!isValidPackageName(pkg) || !DRAFT_RE.test(draft) || draft.includes('..')) return null;
  return { pkg, draft };
}

/** Whether a module specifier is a URL (`http://`, `https://`, `/`) rather than a module ID. */
export function isModuleUrl(idOrUrl) {
  return typeof idOrUrl === 'string'
    && (idOrUrl.startsWith('http://') || idOrUrl.startsWith('https://') || idOrUrl.startsWith('/'));
}

/** Extract the package name (`@scope/pkg` or `pkg`) from any tile or dependency ID. */
export function packageOfId(id) {
  const dep = parseDepId(id);
  if (dep) return dep.pkg;
  const tile = parseBlueprintRef(id);
  return tile ? tile.pkg : null;
}

/**
 * Deterministic, valid CSS class selector derived from a canonicalized tile ID or reference.
 * Canonicalizes `<pkg>@<ver>/<tile>` to `<pkg>@<ver>/<tile>/component` so build CSS scoping
 * and React DOM scope hosts always produce the exact same class.
 */
export function cssScopeClass(idOrRef) {
  let canonical;
  if (idOrRef && typeof idOrRef === 'object') {
    canonical = formatTileId({
      pkg: idOrRef.pkg,
      version: idOrRef.version,
      tile: idOrRef.tile,
      facet: idOrRef.facet || 'component',
    });
  } else if (typeof idOrRef === 'string') {
    const parsed = parseBlueprintRef(idOrRef);
    canonical = parsed ? formatTileId(parsed) : idOrRef;
  } else {
    canonical = String(idOrRef ?? '');
  }

  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hash8 = (hash >>> 0).toString(16).padStart(8, '0');
  const slug = canonical
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'tile';
  return `m-${slug}-${hash8}`;
}

const ARTIFACT_SUFFIX_RE = /^(?:(component|editor|script)\.(js(?:\.map)?|json)|(editor|script)\.(css)|(server|ssr)\.(m?js(?:\.map)?|json))$/;

/** Last `/`-segment of a tile name (`hero` -> `hero`, `forms/button` -> `button`). */
export function tileBaseOf(tile) {
  if (typeof tile !== 'string' || !tile) return '';
  const slash = tile.lastIndexOf('/');
  return slash >= 0 ? tile.slice(slash + 1) : tile;
}

/** CSS asset filename inside `<pkg>@<ver>/<tile>/` (`<tileBase>.styles.css` for component, `<tileBase>.<facet>.css` otherwise). */
export function tileCssFilename(tile, facet = 'component') {
  const base = tileBaseOf(tile);
  if (!facet || facet === 'component') return `${base}.styles.css`;
  return `${base}.${facet}.css`;
}

/** Artifact filename inside `<pkg>@<ver>/<tile>/` (or `distribution.<ext>` for `__palette__/distribution`). */
export function tileArtifactFilename(tile, facet, ext) {
  if (facet === 'distribution') {
    return `distribution.${ext ?? 'json'}`;
  }
  if (ext === 'css') {
    return tileCssFilename(tile, facet);
  }
  const defaultExt = facet === 'server' || facet === 'ssr' ? 'mjs' : 'js';
  const base = tileBaseOf(tile);
  if (ext === 'map') return `${base}.${facet}.${defaultExt}.map`;
  return `${base}.${facet}.${ext ?? defaultExt}`;
}

/** Store-relative artifact path (`<pkg>@<ver>/distribution.json` or `<pkg>@<ver>/<tile>/<tileBase>.<facet>.<ext>`). */
export function tileArtifactPath(idOrRef, ext) {
  let parsed = null;
  if (typeof idOrRef === 'string') {
    parsed = parseBlueprintRef(idOrRef);
  } else if (idOrRef && typeof idOrRef === 'object') {
    const facet = idOrRef.facet || 'component';
    if (
      isValidPackageName(idOrRef.pkg)
      && isValidVersion(idOrRef.version)
      && isValidPathSegments(idOrRef.tile)
      && TILE_FACETS.has(facet)
    ) {
      parsed = { pkg: idOrRef.pkg, version: idOrRef.version, tile: idOrRef.tile, facet };
    }
  }
  if (!parsed) return null;
  const filename = tileArtifactFilename(parsed.tile, parsed.facet, ext);
  if (parsed.facet === 'distribution') {
    return `${parsed.pkg}@${parsed.version}/${filename}`;
  }
  return `${parsed.pkg}@${parsed.version}/${parsed.tile}/${filename}`;
}

/** Store-relative artifact path for any tile, distribution, or `deps/` entity ID. */
export function entityArtifactPath(id, ext) {
  if (isDepId(id)) {
    const cdn = depCdnPath(id);
    if (!cdn) return null;
    if (!ext || ext === 'js') return cdn;
    if (ext === 'css') return cdn.endsWith('.css') ? cdn : cdn.replace(/\.m?js$/, '.css');
    if (ext === 'json') return cdn.endsWith('.css') || cdn.endsWith('.mjs') ? `${cdn}.json` : cdn.replace(/\.js$/, '.json');
    if (ext === 'map' || ext === 'js.map' || ext === 'mjs.map') return `${cdn}.map`;
    return cdn.endsWith('.mjs') ? `${cdn}.${ext}` : cdn.replace(/\.(?:js|css)$/, `.${ext}`);
  }
  return tileArtifactPath(id, ext);
}

/** Reverse-parse `<pkg>@<ver>/<tile>/<tileBase>.<facet>.<ext>`, `<tileBase>.styles.css`, or `<pkg>@<ver>/distribution.json`. */
export function parseTileArtifactPath(artifactPath) {
  const split = splitHeadAndRest(artifactPath);
  if (!split) return null;
  const pv = splitPkgVersion(split.head);
  if (!pv) return null;
  const rest = split.rest;
  if (!rest.includes('/')) {
    if (rest !== 'distribution.json') return null;
    return {
      pkg: pv.pkg,
      version: pv.version,
      tile: DISTRIBUTION_TILE_NAME,
      tileBase: DISTRIBUTION_TILE_NAME,
      facet: 'distribution',
      id: formatDistributionId(pv.pkg, pv.version),
      ext: 'json',
    };
  }
  const lastSlash = rest.lastIndexOf('/');
  const tile = rest.slice(0, lastSlash);
  const file = rest.slice(lastSlash + 1);
  if (!isValidPathSegments(tile)) return null;
  const tileBase = tileBaseOf(tile);
  if (!file.startsWith(`${tileBase}.`)) return null;
  const suffix = file.slice(tileBase.length + 1);
  if (suffix === 'styles.css') {
    return {
      pkg: pv.pkg,
      version: pv.version,
      tile,
      tileBase,
      facet: 'component',
      id: formatTileId({ pkg: pv.pkg, version: pv.version, tile, facet: 'component' }),
      ext: 'css',
    };
  }
  const match = ARTIFACT_SUFFIX_RE.exec(suffix);
  if (!match) return null;
  const facet = match[1] || match[3] || match[5];
  const ext = match[2] || match[4] || match[6];
  return {
    pkg: pv.pkg,
    version: pv.version,
    tile,
    tileBase,
    facet,
    id: formatTileId({ pkg: pv.pkg, version: pv.version, tile, facet }),
    ext,
  };
}
