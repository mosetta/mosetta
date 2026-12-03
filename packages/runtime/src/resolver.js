// Runtime dependency resolver. Replaces the enumerated import map: id→URL is a pure
// formula over the version-qualified full-id, so the only real data is policy (singleton/pin).
// The resolver is package-agnostic: it bakes in NO package names. Version-alignment policy is data,
// supplied by the caller — it lives in the app node's settings in the page tree (content-manager
// configured in the editor), not in this runtime.
import {
  canonicalDepSpecifier,
  depAliasesOf,
  depCdnPath,
  formatDepId,
  isDepId,
  parseDepArtifactPath,
  parseDepId,
  parseTileArtifactPath,
} from './naming.js';

export { canonicalDepSpecifier, depAliasesOf };

// CONTENT-ADDRESSED ARTIFACT URLS. An artifact's address carries its integrity: `…/<id>.js?v=<hash>`.
// A versioned folder alone is not enough — a rebuild under an unchanged version (every deploy
// of a 0.0.1 distribution) replaces the bytes behind the same address, and a cache that still
// holds the old ones (the CDN edge, the browser) serves them against a page that pins the new
// digest: the browser refuses them. With the hash in the address new bytes are a new address.
// The version token is the integrity digest itself, url-safe and short — the SAME function builds
// the shell's preload links, its boot scripts and every url the browser loader resolves, so a
// preloaded script and the script that uses it are one address.
/** the url-safe version token of an integrity (`sha256-…`); null without one */
export function versionTokenOf(integrity) {
  if (typeof integrity !== 'string' || !integrity) return null;
  const digest = integrity.replace(/^sha\d+-/, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return digest ? digest.slice(0, 16) : null;
}

/** `url` addressed by its content: `?v=<token>` appended when the integrity is known */
export function versionedUrl(url, integrity) {
  const token = versionTokenOf(integrity);
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${token}`;
}

function lookupDepAware(fn, id) {
  if (!fn) return undefined;
  const direct = fn(id);
  if (direct !== undefined) return direct;
  if (!isDepId(id)) return undefined;
  for (const alias of depAliasesOf(id)) {
    if (alias === id) continue;
    const hit = fn(alias);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * Inspect a module or runtime URL and return `{ id, root }` where `id` is the parsed canonical
 * tile/dep module ID and `root` is the provider base URL ending in `/` (or `''` for unrooted).
 */
export function extractModuleMatch(url) {
  if (typeof url !== 'string' || !url) return null;
  const noQuery = url.split(/[?#]/, 1)[0];
  let prefixOrigin = '';
  let rawPath = noQuery;
  const schemeIdx = noQuery.indexOf('://');
  if (schemeIdx > 0) {
    const pathStart = noQuery.indexOf('/', schemeIdx + 3);
    if (pathStart < 0) return null;
    prefixOrigin = noQuery.slice(0, pathStart);
    rawPath = noQuery.slice(pathStart);
  }
  const hasLeadingSlash = Boolean(prefixOrigin) || rawPath.startsWith('/');
  const trimmed = rawPath.replace(/^\/+/, '');
  if (!trimmed) return null;
  const rawSegs = trimmed.split('/');
  const segs = [];
  for (const seg of rawSegs) {
    try {
      const dec = decodeURIComponent(seg);
      if (dec.includes('/')) return null;
      segs.push(dec);
    } catch {
      return null;
    }
  }
  const buildRoot = (idx) => {
    const prefix = idx > 0 ? `${rawSegs.slice(0, idx).join('/')}/` : '';
    if (prefixOrigin) return `${prefixOrigin}/${prefix}`;
    return hasLeadingSlash ? `/${prefix}` : prefix;
  };
  const last = segs[segs.length - 1];
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i] === 'deps' && i + 1 < segs.length) {
      const parsedDep = parseDepArtifactPath(segs.slice(i).join('/'));
      if (parsedDep && (parsedDep.ext === 'js' || parsedDep.ext === 'mjs')) {
        return { id: parsedDep.id, root: buildRoot(i) };
      }
    }
    if (last.endsWith('.js')) {
      const minSegs = segs[i].startsWith('@') ? 4 : 3;
      if (segs.length - i >= minSegs) {
        const parsedTile = parseTileArtifactPath(segs.slice(i).join('/'));
        if (parsedTile && parsedTile.ext === 'js') {
          return { id: parsedTile.id, root: buildRoot(i) };
        }
      }
    }
  }
  return null;
}

// Distributive root of the importer: artifacts live at <root>/{<pkg>@<ver>,deps,runtime}/...
// Derived from parentUrl so an ISOLATED dep resolves against its importer's OWN provider
// (multi-provider co-location), falling back to a configured base for top-level imports (no parent).
function providerRootOf(parentUrl, fallbackBase) {
  if (parentUrl) {
    const match = extractModuleMatch(parentUrl);
    if (match) return match.root || fallbackBase;
    const rtIdx = parentUrl.lastIndexOf('/runtime/');
    if (rtIdx >= 0) return parentUrl.slice(0, rtIdx + 1);
  }
  return fallbackBase;
}

// Apply version policy to an incoming dep full-id. Returns the canonical full-id to load plus flags:
// - singleton: must be ONE instance per page → resolve against the host origin (base), not parentUrl.
// - version remap (pin/version): every version of the pkg collapses to the canonical one.
// A pkg absent from `shared` is isolatable: identity + co-located origin (multiple versions coexist).
function applyPolicy(id, shared) {
  const parsed = parseDepId(id);
  if (!parsed) return { target: id, singleton: false };
  const canonicalSpec = canonicalDepSpecifier(parsed);
  for (const key of Object.keys(shared)) {
    const normKey = canonicalDepSpecifier(key);
    if (parsed.specifier !== key && canonicalSpec !== normKey) continue;
    const rule = shared[key] || {};
    const ver = rule.pin || rule.version; // explicit canonical version, if declared
    return {
      target: ver ? formatDepId(parsed.specifier, ver) : id,
      singleton: rule.singleton === true,
      key,
      requested: parsed.version,
      canonical: ver || parsed.version,
    };
  }
  return { target: id, singleton: false };
}

/**
 * Create a resolver. `base` is the host distributive root (where the page/app module is served) —
 * SINGLETONS resolve against it so every component, regardless of its own provider origin, shares
 * one instance. `config` is `{ shared }`. `setConfig` lets the bootstrap refine policy before
 * importing page modules.
 *
 * `integrityOf(id)` — the artifact's integrity when known: the url is then content-addressed.
 *
 * `baseOf(id)` — where the page's catalog says the entity lives (the base of its code source, when
 * it is not the host's): an id the catalog places is read THERE, singleton or not — a site's code
 * may come from several sources, and a package one source's blocks import may lie with another.
 * An id it does not place falls back to the rules above.
 *
 * @param {{ base?: string, config?: { shared?: Record<string, unknown> }, warn?: (m: string) => void, integrityOf?: (id: string) => string | undefined, baseOf?: (id: string) => string | undefined }} [options]
 */
export function createResolver({ base, config, warn = (m) => console.warn(m), integrityOf, baseOf } = {}) {
  let shared = { ...(config && config.shared) };
  const warned = new Set();

  function maybeWarn(p, parentUrl) {
    if (p.requested === p.canonical) return;
    const k = `${p.key}:${p.requested}->${p.canonical}`;
    if (warned.has(k)) return;
    warned.add(k);
    const major = (v) => String(v).split('.')[0];
    const sev = major(p.requested) !== major(p.canonical)
      ? 'major mismatch — likely incompatible'
      : 'version substitution';
    warn(`[mosetta] singleton ${p.key}: ${p.requested} → ${p.canonical} (${sev})`
      + (parentUrl ? ` for ${parentUrl}` : ''));
  }

  return {
    setConfig(cfg) {
      shared = { ...(cfg && cfg.shared) };
    },
    get shared() {
      return shared;
    },
    // returns `{ target, url, integrity }` for a dep full-id, or null if `id` is not ours
    resolve(id, parentUrl) {
      if (!isDepId(id)) return null;
      const p = applyPolicy(id, shared);
      // where the catalog places the (canonical) id; else singleton → canonical HOST origin (base)
      // so cross-provider components dedup to one instance; isolated → co-located with the importer
      const root = lookupDepAware(baseOf, p.target) || (p.singleton ? base : providerRootOf(parentUrl, base));
      if (p.singleton) maybeWarn(p, parentUrl);
      const integrity = lookupDepAware(integrityOf, p.target);
      const cdn = depCdnPath(p.target);
      if (!cdn) return null;
      const rawUrl = root ? new URL(cdn, root).href : cdn;
      // content-addressed when the caller knows the artifact's integrity (the browser, from the
      // page's catalog); the server links by address and passes none
      return {
        target: p.target,
        url: versionedUrl(rawUrl, integrity),
        integrity,
      };
    },
    // returns a resolved URL for a dep full-id, or null if `id` is not ours (caller falls back)
    resolveUrl(id, parentUrl) {
      const hit = this.resolve(id, parentUrl);
      return hit ? hit.url : null;
    },
  };
}
