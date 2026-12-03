/**
 * @doc Client-only SPA build and external `tileHosts` support
 *
 * Resolves external HTTPS `tileHosts` from `--tile-host` CLI flags or host config, fetches
 * each host's `modules.json` so already-hosted tiles and packages are treated as `released`,
 * builds `dist/public/spa-config.json` (`mosetta-spa-v1`), and renders a catch-all client-only
 * `dist/public/index.html` SPA shell that works on any static host (S3, CDN, GitHub Pages, Nginx)
 * with zero Mosetta backend.
 */

import {
  DEPS_INDEX_KEY,
  parseDepsIndex,
  parseReleaseManifest,
  parseStoreIndex,
  releasedIdsFromIndexes,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/runtime/catalog';
import { silentLog } from './log.mjs';
import { EMBEDDED_NAMING_SCRIPT } from './namingSnippet.mjs';
import { escapeHtml, safeInlineJson } from './showcaseHtml.mjs';

export const SPA_CONFIG_FORMAT = 'mosetta-spa-v1';

const LANG_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const NAMED_HOST_RE = /^([A-Za-z0-9][A-Za-z0-9_-]*)=(https?:\/\/.+)$/i;

/** Ensure an HTTP(S) URL is valid and ends with a single trailing slash. */
export function normalizeTileHostUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('tileHosts: URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`tileHosts: invalid URL "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`tileHosts: URL "${rawUrl}" must use https:// (or http://)`);
  }
  if (parsed.pathname.endsWith(`/${STORE_INDEX_KEY}`)) {
    return new URL('./', parsed).href;
  }
  const base = `${parsed.origin}${parsed.pathname}`;
  return base.endsWith('/') ? base : `${base}/`;
}

/** Parse a single `--tile-host` CLI argument (`<url>` or `<key>=<url>`). */
export function parseTileHostFlag(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('build: --tile-host requires a URL or <key>=<url>');
  }
  const trimmed = raw.trim();
  const named = NAMED_HOST_RE.exec(trimmed);
  if (named) {
    return { key: named[1], url: normalizeTileHostUrl(named[2]) };
  }
  return { key: null, url: normalizeTileHostUrl(trimmed) };
}

function deriveHostKey(normalizedUrl, usedKeys) {
  const parsed = new URL(normalizedUrl);
  const segments = parsed.pathname.split('/').filter(Boolean);
  const rawBase = segments.length > 0 ? segments[segments.length - 1] : parsed.hostname;
  const slug = rawBase.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'host';
  if (!usedKeys.has(slug)) {
    usedKeys.add(slug);
    return slug;
  }
  let idx = 2;
  while (usedKeys.has(`${slug}-${idx}`)) idx++;
  const unique = `${slug}-${idx}`;
  usedKeys.add(unique);
  return unique;
}

/**
 * Merge external `tileHosts` (either `Record<string, string>` or `readonly string[]`)
 * with CLI `--tile-host` flags into a normalized `Record<string, string>` of trailing-slash URLs.
 */
export function resolveTileHosts(manifestTileHosts, cliTileHosts) {
  const result = {};
  const usedKeys = new Set();
  const seenUrls = new Set();

  if (Array.isArray(manifestTileHosts)) {
    for (const entry of manifestTileHosts) {
      const url = normalizeTileHostUrl(entry);
      if (seenUrls.has(url)) continue;
      const key = deriveHostKey(url, usedKeys);
      result[key] = url;
      seenUrls.add(url);
    }
  } else if (manifestTileHosts && typeof manifestTileHosts === 'object') {
    for (const [rawKey, rawUrl] of Object.entries(manifestTileHosts)) {
      const key = String(rawKey).trim();
      if (!key) throw new Error('tileHosts: host key must be a non-empty string');
      const url = normalizeTileHostUrl(rawUrl);
      result[key] = url;
      usedKeys.add(key);
      seenUrls.add(url);
    }
  }

  if (Array.isArray(cliTileHosts)) {
    for (const raw of cliTileHosts) {
      const { key, url } = parseTileHostFlag(raw);
      if (key) {
        result[key] = url;
        usedKeys.add(key);
        seenUrls.add(url);
      } else if (!seenUrls.has(url)) {
        const derived = deriveHostKey(url, usedKeys);
        result[derived] = url;
        seenUrls.add(url);
      }
    }
  } else if (cliTileHosts && typeof cliTileHosts === 'object') {
    for (const [rawKey, rawUrl] of Object.entries(cliTileHosts)) {
      const key = String(rawKey).trim();
      if (!key) throw new Error('tileHosts: host key must be a non-empty string');
      const url = normalizeTileHostUrl(rawUrl);
      result[key] = url;
      usedKeys.add(key);
      seenUrls.add(url);
    }
  }

  return result;
}

/** Normalize project `config.json` language settings into `{ languages, defaultLanguage }`. */
export function parseProjectLanguages(rawConfig) {
  const list = Array.isArray(rawConfig?.languages)
    ? rawConfig.languages
      .filter((l) => typeof l === 'string' && LANG_CODE_RE.test(l.trim()))
      .map((l) => l.trim().toLowerCase())
    : [];
  const unique = [...new Set(list)];
  if (!unique.length) return { languages: ['en'], defaultLanguage: 'en' };
  const preferred = typeof rawConfig?.defaultLanguage === 'string'
    ? rawConfig.defaultLanguage.trim().toLowerCase()
    : unique[0];
  const defaultLanguage = unique.includes(preferred) ? preferred : unique[0];
  return {
    languages: [defaultLanguage, ...unique.filter((l) => l !== defaultLanguage)],
    defaultLanguage,
  };
}

/**
 * Fetch `<base>index.json` (+ `deps/index.json` and latest release manifests) from every
 * configured external tileHost and collect their released IDs and provider-tagged catalog entries.
 * @param {Record<string, string>} tileHosts
 * @param {{ fetchImpl?: typeof fetch, log?: (line: string) => unknown, signal?: AbortSignal }} [options]
 * @returns {Promise<{ releasedIds: Set<string>, catalog: Record<string, Record<string, unknown>>, hosts: Record<string, string> }>}
 */
export async function fetchTileHostCatalogs(tileHosts, { fetchImpl = fetch, log = silentLog, signal } = {}) {
  const entries = Object.entries(tileHosts ?? {});
  const releasedIds = new Set();
  /** @type {Record<string, Record<string, unknown>>} */
  const catalog = {};

  for (const [key, baseUrl] of entries) {
    const normalizedBase = normalizeTileHostUrl(baseUrl);
    const indexUrl = new URL(STORE_INDEX_KEY, normalizedBase).href;
    const res = await fetchImpl(indexUrl, {
      headers: { accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`build: tileHost "${key}" (${indexUrl}) answered ${res.status}`);
    }
    let parsed;
    try {
      parsed = await res.json();
    } catch (err) {
      throw new Error(`build: tileHost "${key}" (${indexUrl}) returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const storeIndex = parseStoreIndex(parsed);
    if (storeIndex) {
      let depsIndex = null;
      const depsUrl = new URL(DEPS_INDEX_KEY, normalizedBase).href;
      const depsRes = await fetchImpl(depsUrl, {
        headers: { accept: 'application/json' },
        signal: signal ?? AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (depsRes?.ok) {
        depsIndex = parseDepsIndex(await depsRes.json().catch(() => null));
      }
      for (const id of releasedIdsFromIndexes(storeIndex, depsIndex)) releasedIds.add(id);
      for (const [pkg, meta] of Object.entries(storeIndex.palettes)) {
        if (!meta.latest) continue;
        const manifestUrl = new URL(releaseManifestKeyOf(pkg, meta.latest), normalizedBase).href;
        const mRes = await fetchImpl(manifestUrl, {
          headers: { accept: 'application/json' },
          signal: signal ?? AbortSignal.timeout(10_000),
        });
        if (!mRes.ok) continue;
        const manifest = parseReleaseManifest(await mRes.json().catch(() => null));
        for (const desc of manifest?.entities ?? []) {
          if (!desc || typeof desc.id !== 'string') continue;
          releasedIds.add(desc.id);
          if (!catalog[desc.id]) catalog[desc.id] = { ...desc, provider: key };
        }
      }
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.released)) {
      for (const id of parsed.released) {
        if (typeof id === 'string') releasedIds.add(id);
      }
    } else {
      throw new Error(`build: tileHost "${key}" (${indexUrl}) is not a valid index.json store index`);
    }
  }

  if (entries.length > 0) {
    log(`build: reusing ${releasedIds.size} module id(s) from ${entries.length} external tileHost(s)`);
  }

  return { releasedIds, catalog, hosts: tileHosts };
}

/**
 * Build the `dist/public/spa-config.json` manifest object (`mosetta-spa-v1`).
 * @param {{ tileHosts?: Record<string, string>, pages?: readonly unknown[], languages?: unknown }} [input]
 */
export function buildSpaConfig({ tileHosts = {}, pages = [], languages } = {}) {
  const normalizedPages = pages.map((pg) => {
    const doc = pg && typeof pg === 'object' && 'json' in pg ? pg.json : pg;
    const name = (pg && typeof pg.name === 'string' && pg.name)
      || (doc && typeof doc.name === 'string' && doc.name)
      || 'index';
    const pattern = typeof doc?.pattern === 'string' && doc.pattern ? doc.pattern : '/';
    const title = typeof doc?.meta?.title === 'string' && doc.meta.title ? doc.meta.title : undefined;
    return {
      name,
      pattern,
      ...(title ? { title } : {}),
    };
  });

  return {
    format: SPA_CONFIG_FORMAT,
    tileHosts,
    pages: normalizedPages,
    languages: parseProjectLanguages(languages),
  };
}

const SPA_SHELL_SCRIPT = `
(function () {
  ${EMBEDDED_NAMING_SCRIPT}
  var DOC_QUERY_PARAM = '__mosetta_doc';
  var PARAM_RE = /^\\{([A-Za-z_][A-Za-z0-9_]*)\\}$/;
  var REST_RE = /^\\{\\.\\.\\.([A-Za-z_][A-Za-z0-9_]*)\\}$/;
  var KIND_RANK = { literal: 3, param: 2, rest: 1 };
  var ENDED_RANK = 1.5;

  function withSlash(u) {
    return u.endsWith('/') ? u : u + '/';
  }

  function resolveLocalBase() {
    var baseEl = document.querySelector('base[href]');
    if (baseEl) return withSlash(new URL(baseEl.getAttribute('href'), location.href).href);
    return withSlash(location.origin + '/');
  }

  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (_e) { return s; }
  }

  function splitPath(pathname) {
    return String(pathname || '/').split('/').filter(Boolean).map(safeDecode);
  }

  function parsePattern(pattern) {
    var at = pattern.indexOf('?');
    var pathPart = at === -1 ? pattern : pattern.slice(0, at);
    var searchPart = at === -1 ? '' : pattern.slice(at + 1);
    var names = new Set();
    var claim = function (name) {
      if (names.has(name)) throw new Error('duplicate param ' + name);
      names.add(name);
      return name;
    };
    var segments = splitPath(pathPart).map(function (raw) {
      var rest = REST_RE.exec(raw);
      if (rest) return { kind: 'rest', name: claim(rest[1]) };
      var param = PARAM_RE.exec(raw);
      return param ? { kind: 'param', name: claim(param[1]) } : { kind: 'literal', text: raw };
    });
    if (segments.filter(function (s) { return s.kind === 'rest'; }).length > 1) {
      throw new Error('multiple rest segments');
    }
    var query = [];
    new URLSearchParams(searchPart).forEach(function (value, key) {
      var param = PARAM_RE.exec(value);
      query.push(param ? { key: key, kind: 'param', name: claim(param[1]) } : { key: key, kind: 'literal', value: value });
    });
    return { pattern: pattern, segments: segments, query: query };
  }

  function matchPattern(parsed, url) {
    var pathSegs = splitPath(url.pathname);
    var params = {};
    var segments = parsed.segments;
    var restAt = segments.findIndex(function (s) { return s.kind === 'rest'; });
    var matchOne = function (seg, value) {
      if (seg.kind === 'literal') return seg.text === value;
      if (seg.kind === 'param') params[seg.name] = value;
      return true;
    };
    if (restAt === -1) {
      if (pathSegs.length !== segments.length) return null;
      for (var i = 0; i < segments.length; i++) {
        if (!matchOne(segments[i], pathSegs[i])) return null;
      }
    } else {
      var before = segments.slice(0, restAt);
      var after = segments.slice(restAt + 1);
      if (pathSegs.length < before.length + after.length) return null;
      for (var j = 0; j < before.length; j++) {
        if (!matchOne(before[j], pathSegs[j])) return null;
      }
      for (var k = 0; k < after.length; k++) {
        if (!matchOne(after[k], pathSegs[pathSegs.length - after.length + k])) return null;
      }
      params[segments[restAt].name] = pathSegs.slice(before.length, pathSegs.length - after.length);
    }
    var query = {};
    for (var q = 0; q < parsed.query.length; q++) {
      var rule = parsed.query[q];
      var val = url.searchParams.get(rule.key);
      if (rule.kind === 'literal') {
        if (val !== rule.value) return null;
      } else if (val !== null) {
        query[rule.name] = val;
      }
    }
    return { pattern: parsed.pattern, params: params, query: query };
  }

  function compareSpecificity(a, b) {
    var n = Math.max(a.segments.length, b.segments.length);
    for (var i = 0; i < n; i++) {
      var ra = a.segments[i] ? KIND_RANK[a.segments[i].kind] : ENDED_RANK;
      var rb = b.segments[i] ? KIND_RANK[b.segments[i].kind] : ENDED_RANK;
      if (ra !== rb) return rb - ra;
    }
    var qa = a.query.filter(function (q) { return q.kind === 'literal'; }).length;
    var qb = b.query.filter(function (q) { return q.kind === 'literal'; }).length;
    if (qa !== qb) return qb - qa;
    if (a.query.length !== b.query.length) return b.query.length - a.query.length;
    return a.pattern.localeCompare(b.pattern);
  }

  function languageOfPath(pathname, languages) {
    var list = (languages && Array.isArray(languages.languages) && languages.languages.length) ? languages.languages : ['en'];
    var def = (languages && languages.defaultLanguage) || list[0];
    var parts = String(pathname || '/').split('/').filter(Boolean);
    if (parts.length > 0 && list.indexOf(parts[0].toLowerCase()) >= 0) {
      var lang = parts[0].toLowerCase();
      var rest = '/' + parts.slice(1).join('/');
      return { lang: lang, pathname: rest || '/' };
    }
    return { lang: def, pathname: pathname || '/' };
  }

  function versionTokenOf(integrity) {
    if (typeof integrity !== 'string' || !integrity) return null;
    var digest = integrity.replace(/^sha\\d+-/, '').replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    return digest ? digest.slice(0, 16) : null;
  }

  function versionedUrl(url, integrity) {
    var tok = versionTokenOf(integrity);
    if (!tok) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'v=' + tok;
  }

  function toEsmNamespace(exp) {
    if (exp && typeof exp === 'object' && exp.__esModule) return exp;
    if (exp && (typeof exp === 'object' || typeof exp === 'function')) {
      var ns = Object.create(null);
      Object.defineProperty(ns, 'default', { enumerable: true, value: exp });
      Object.keys(exp).forEach(function (k) {
        if (k === 'default') return;
        Object.defineProperty(ns, k, { enumerable: true, get: function () { return exp[k]; } });
      });
      return ns;
    }
    return { default: exp };
  }

  function scriptFullIdOf(ref) {
    if (typeof ref !== 'string') return null;
    var parsed = __mNaming.parseBlueprintRef(ref);
    if (!parsed) return null;
    return __mNaming.formatTileId({
      pkg: parsed.pkg,
      version: parsed.version,
      tile: parsed.tile,
      facet: 'script',
    });
  }

  function collectTreeRefs(node, eagerOnly) {
    var refs = new Set();
    function walk(n, inheritedLazy) {
      if (!n || typeof n !== 'object') return;
      var lazy = inheritedLazy || n.lazy === true;
      if (typeof n.reference === 'string' && (!eagerOnly || !lazy)) {
        refs.add(n.reference);
      }
      var kids = Array.isArray(n.children) ? n.children : [];
      for (var i = 0; i < kids.length; i++) walk(kids[i], lazy);
    }
    walk(node, false);
    if (typeof node.fallback === 'string') refs.add(node.fallback);
    return Array.from(refs);
  }

  var localBase = resolveLocalBase();
  var cfgEl = document.getElementById('mosettaSpaConfig');
  var inlineConfig = cfgEl ? JSON.parse(cfgEl.textContent || '{}') : {};
  var providers = {};
  var mergedCatalog = {};
  var pkgBySpec = new Map();
  var pages = [];
  var languages = inlineConfig.languages || { languages: ['en'], defaultLanguage: 'en' };
  var loadedCss = new Set();
  var loadedTiles = new Map();
  var pendingTiles = new Map();
  var activeMount = null;
  var activeRootRef = null;
  var navSeq = 0;

  function addCatalog(entries, providerKey, prefer) {
    if (!Array.isArray(entries)) return;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || typeof entry.id !== 'string') continue;
      if (prefer || !mergedCatalog[entry.id]) {
        mergedCatalog[entry.id] = providerKey ? Object.assign({}, entry, { provider: providerKey }) : Object.assign({}, entry);
      }
      var parsed = __mNaming.parseDepId(entry.id);
      if (parsed) {
        var specKey = __mNaming.canonicalDepSpecifier(parsed);
        if (prefer || !pkgBySpec.has(specKey)) {
          pkgBySpec.set(specKey, entry.id);
        }
      }
    }
  }

  function baseForId(id) {
    var entry = mergedCatalog[id];
    if (entry && entry.provider && providers[entry.provider]) {
      return withSlash(providers[entry.provider]);
    }
    return localBase;
  }

  function applyVersionPolicy(id, shared) {
    if (!shared) return id;
    var parsed = __mNaming.parseDepId(id);
    if (!parsed) return id;
    var spec = __mNaming.canonicalDepSpecifier(parsed);
    var keys = Object.keys(shared);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (spec !== __mNaming.canonicalDepSpecifier(k)) continue;
      var rule = shared[k] || {};
      var ver = rule.pin || rule.version;
      if (ver) return __mNaming.formatDepId(parsed.specifier, ver);
      break;
    }
    return id;
  }

  function resolveCatalogId(id, shared) {
    var mapped = applyVersionPolicy(id, shared);
    var canonical = __mNaming.canonicalTileId(mapped);
    if (mergedCatalog[canonical]) return canonical;
    if (mergedCatalog[mapped]) return mapped;
    if (__mNaming.isDepId(mapped)) {
      var mappedAliases = __mNaming.depAliasesOf(mapped);
      for (var i = 0; i < mappedAliases.length; i++) {
        if (mergedCatalog[mappedAliases[i]]) return mappedAliases[i];
      }
    }
    if (mergedCatalog[id]) return id;
    var parsed = __mNaming.parseDepId(mapped);
    if (parsed) {
      var specKey = __mNaming.canonicalDepSpecifier(parsed);
      if (pkgBySpec.has(specKey)) return pkgBySpec.get(specKey);
    }
    return canonical;
  }

  function createSpaModuleLoader() {
    var registry = (globalThis.__mosetta__ = globalThis.__mosetta__ || {});
    var urlFactories = new Map();
    var instances = new Map();
    var inFlight = new Map();
    var sharedPolicy = {};

    function targetFor(idOrUrl, parentUrl) {
      if (typeof idOrUrl === 'string' && !__mNaming.isModuleUrl(idOrUrl)) {
        var id = resolveCatalogId(idOrUrl, sharedPolicy);
        var entry = mergedCatalog[id];
        var isCss = Boolean(entry && entry.reference && entry.reference.type === 'css');
        var base = baseForId(id);
        var integrity = entry ? entry.integrity : undefined;
        var raw = new URL(__mNaming.moduleJsPath(id), base).href;
        return { id: id, url: versionedUrl(raw, integrity), integrity: integrity, isCss: isCss };
      }
      var abs = new URL(String(idOrUrl), parentUrl || localBase).href;
      var matched = __mNaming.extractModuleMatch(abs);
      var extracted = matched ? matched.id : null;
      var rec = extracted ? mergedCatalog[resolveCatalogId(extracted, sharedPolicy)] : null;
      return { id: extracted, url: abs, integrity: rec ? rec.integrity : undefined, isCss: false };
    }

    function loadScript(url, integrity) {
      return new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = url;
        script.async = true;
        script.crossOrigin = 'anonymous';
        if (integrity) script.integrity = integrity;
        script.addEventListener('load', function () { resolve(); }, { once: true });
        script.addEventListener('error', function () {
          script.remove();
          reject(new Error('[mosetta spa] failed to load script: ' + url));
        }, { once: true });
        (document.head || document.documentElement).appendChild(script);
      });
    }

    function ensureLoaded(target) {
      if (urlFactories.has(target.url)) return Promise.resolve(urlFactories.get(target.url));
      if (target.id && Array.isArray(registry[target.id])) {
        urlFactories.set(target.url, registry[target.id]);
        return Promise.resolve(registry[target.id]);
      }
      var pending = inFlight.get(target.url);
      if (!pending) {
        pending = loadScript(target.url, target.integrity).then(function () {
          var entry = target.id ? registry[target.id] : null;
          if (!Array.isArray(entry) || typeof entry[0] !== 'function') {
            throw new Error('[mosetta spa] module did not register factory: ' + (target.id || target.url));
          }
          urlFactories.set(target.url, entry);
          return entry;
        }).catch(function (err) {
          inFlight.delete(target.url);
          throw err;
        });
        inFlight.set(target.url, pending);
      }
      return pending;
    }

    function ensureGraph(target, visited) {
      if (target.isCss) return Promise.resolve();
      return ensureLoaded(target).then(function (entry) {
        var deps = Array.isArray(entry[1]) ? entry[1] : [];
        return Promise.all(deps.map(function (depId) {
          var next = targetFor(depId, target.url);
          if (next.isCss || visited.has(next.url)) return Promise.resolve();
          visited.add(next.url);
          return ensureGraph(next, visited);
        }));
      });
    }

    function instantiate(target) {
      var cached = instances.get(target.url);
      if (cached) return cached.exports;
      var entry = urlFactories.get(target.url) || (target.id ? registry[target.id] : null);
      if (!entry) throw new Error('[mosetta spa] module not loaded: ' + (target.id || target.url));
      var mod = { exports: {} };
      instances.set(target.url, mod);
      var localRequire = function (depId) {
        var next = targetFor(depId, target.url);
        if (next.isCss) return {};
        return instantiate(next);
      };
      var meta = {
        url: target.url,
        import: function (spec) { return importModule(spec, target.url); },
      };
      try {
        entry[0](localRequire, mod.exports, mod, meta);
      } catch (err) {
        instances.delete(target.url);
        throw err;
      }
      return mod.exports;
    }

    function importModule(idOrUrl, parentUrl) {
      var target = targetFor(idOrUrl, parentUrl);
      if (instances.has(target.url)) return Promise.resolve(toEsmNamespace(instances.get(target.url).exports));
      var visited = new Set([target.url]);
      return ensureGraph(target, visited).then(function () {
        return toEsmNamespace(instantiate(target));
      });
    }

    return {
      import: importModule,
      setSharedPolicy: function (shared) { sharedPolicy = shared || {}; },
      resolvePkg: function (specifier) {
        var id = pkgBySpec.get(__mNaming.canonicalDepSpecifier(specifier));
        return id ? importModule(id) : Promise.resolve(null);
      },
    };
  }

  var moduleLoader = createSpaModuleLoader();
  globalThis.__mosettaLoader__ = moduleLoader;

  function ensureCssUrl(url, integrity) {
    if (loadedCss.has(url)) return Promise.resolve();
    loadedCss.add(url);
    return new Promise(function (resolve) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      link.crossOrigin = 'anonymous';
      if (integrity) link.integrity = integrity;
      link.addEventListener('load', function () { resolve(); }, { once: true });
      link.addEventListener('error', function () { resolve(); }, { once: true });
      document.head.appendChild(link);
    });
  }

  function closureForRefs(refs, includeLazy) {
    var seen = new Set();
    var order = [];
    var queue = refs.slice();
    while (queue.length > 0) {
      var id = resolveCatalogId(queue.shift(), null);
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      var desc = mergedCatalog[id];
      if (!desc) continue;
      var deps = Array.isArray(desc.dependencies) ? desc.dependencies : [];
      for (var i = 0; i < deps.length; i++) queue.push(deps[i]);
      if (includeLazy && Array.isArray(desc.lazyDependencies)) {
        for (var j = 0; j < desc.lazyDependencies.length; j++) queue.push(desc.lazyDependencies[j]);
      }
    }
    return order;
  }

  function ensureStylesForRefs(refs) {
    var ids = closureForRefs(refs, false);
    var pkgStyles = [];
    var tileStyles = [];
    ids.forEach(function (id) {
      var desc = mergedCatalog[id];
      if (!desc || !Array.isArray(desc.assets)) return;
      var base = baseForId(id);
      var isPkg = __mNaming.isDepId(id);
      var entityDir = __mNaming.entityDirOf(desc.id);
      var isCssEntity = Boolean(desc.reference && desc.reference.type === 'css');
      desc.assets.forEach(function (asset) {
        if (typeof asset === 'string' && asset.endsWith('.css')) {
          var href = versionedUrl(new URL(entityDir + '/' + asset, base).href, desc.integrity);
          (isPkg ? pkgStyles : tileStyles).push({ href: href, integrity: isCssEntity ? desc.integrity : undefined });
        }
      });
    });
    return Promise.all(pkgStyles.concat(tileStyles).map(function (item) {
      return ensureCssUrl(item.href, item.integrity);
    }));
  }

  function loadTile(ref) {
    var canonical = __mNaming.canonicalTileId(ref);
    var ready = loadedTiles.get(ref) || loadedTiles.get(canonical);
    if (ready && !ready.error) return Promise.resolve(ready);
    var pending = pendingTiles.get(canonical) || pendingTiles.get(ref);
    if (pending) return pending;
    var p = Promise.all([ensureStylesForRefs([canonical]), moduleLoader.import(canonical)]).then(
      function (res) {
        var ns = res[1];
        var item = { reference: ref, module: ns.default !== undefined ? ns.default : ns };
        loadedTiles.set(ref, item);
        if (canonical !== ref) loadedTiles.set(canonical, item);
        pendingTiles.delete(canonical);
        return item;
      },
      function (error) {
        var item = { reference: ref, error: error };
        loadedTiles.set(ref, item);
        if (canonical !== ref) loadedTiles.set(canonical, item);
        pendingTiles.delete(canonical);
        return item;
      }
    );
    pendingTiles.set(canonical, p);
    return p;
  }

  var tilesHolder = {
    getModule: function (ref) { return loadedTiles.get(ref) || loadedTiles.get(__mNaming.canonicalTileId(ref)); },
    loadModule: function (ref) { return loadTile(ref); },
    prepare: function (envelope) {
      if (envelope && envelope.settings && envelope.settings.versions && envelope.settings.versions.shared) {
        moduleLoader.setSharedPolicy(envelope.settings.versions.shared);
      }
      var eagerRefs = collectTreeRefs(envelope, true);
      return ensureStylesForRefs(eagerRefs).then(function () {
        return Promise.all(eagerRefs.map(function (ref) {
          var prev = loadedTiles.get(ref);
          if (prev && prev.error) loadedTiles.delete(ref);
          return loadTile(ref);
        }));
      }).then(function () {});
    },
  };
  globalThis.__mosettaModules__ = tilesHolder;

  function resolveRoute(urlInput) {
    var url = typeof urlInput === 'string' ? new URL(urlInput, location.href) : urlInput;
    var langInfo = languageOfPath(url.pathname, languages);
    var stripped = new URL(url.href);
    stripped.pathname = langInfo.pathname;

    var best = null;
    for (var i = 0; i < pages.length; i++) {
      var pg = pages[i];
      if (!pg || typeof pg.pattern !== 'string') continue;
      var parsed;
      try { parsed = parsePattern(pg.pattern); } catch (_e) { continue; }
      var match = matchPattern(parsed, stripped);
      if (!match) continue;
      if (!best || compareSpecificity(parsed, best.parsed) < 0) {
        best = { parsed: parsed, page: pg, match: match };
      }
    }
    if (!best) return null;

    var search = {};
    url.searchParams.forEach(function (value, key) {
      if (key !== DOC_QUERY_PARAM && key !== 'previewToken' && key !== 'editorBridge') {
        search[key] = value;
      }
    });

    var route = {
      pattern: best.match.pattern,
      params: best.match.params,
      query: best.match.query,
      lang: langInfo.lang,
      addressing: {
        scheme: 'prefix',
        languages: languages.languages.slice(),
        defaultLanguage: languages.defaultLanguage,
      },
      path: langInfo.pathname,
      search: search,
    };

    var allRefs = collectTreeRefs(best.page, false);
    allRefs.forEach(function (r) {
      var sid = scriptFullIdOf(r);
      if (sid && mergedCatalog[sid]) allRefs.push(sid);
    });
    var slice = {};
    closureForRefs(allRefs, true).forEach(function (id) {
      if (mergedCatalog[id]) slice[id] = mergedCatalog[id];
    });

    var envelope = Object.assign({}, best.page, {
      route: route,
      hostBase: localBase,
      ssrRendered: false,
      catalog: slice,
    });
    if (Object.keys(providers).length > 0) {
      envelope.providers = Object.assign({}, providers);
    }
    return { page: best.page, envelope: envelope, route: route };
  }

  function syncHead(page) {
    var meta = page && page.meta && typeof page.meta === 'object' ? page.meta : null;
    if (meta && typeof meta.title === 'string' && meta.title) {
      document.title = meta.title;
    }
    if (meta && typeof meta.description === 'string') {
      var el = document.querySelector('meta[name="description"]');
      if (!el) {
        el = document.createElement('meta');
        el.name = 'description';
        document.head.appendChild(el);
      }
      el.setAttribute('content', meta.description);
    }
  }

  function unmountActive() {
    if (activeMount && typeof activeMount.unmount === 'function') {
      try { activeMount.unmount(); } catch (_e) { /* ignore unmount error */ }
    }
    activeMount = null;
    activeRootRef = null;
  }

  function renderNotFound(pathname) {
    unmountActive();
    var rootEl = document.getElementById('root');
    if (!rootEl) return;
    rootEl.innerHTML = '';
    var box = document.createElement('div');
    box.style.cssText = 'max-width:480px;margin:64px auto;padding:24px;font-family:system-ui,sans-serif;color:#0f172a';
    var h1 = document.createElement('h1');
    h1.style.cssText = 'margin:0 0 8px;font-size:20px';
    h1.textContent = '404 — Page not found';
    var p = document.createElement('p');
    p.style.cssText = 'margin:0 0 16px;color:#475569';
    p.textContent = 'No route in pages.json matches ' + pathname;
    box.appendChild(h1);
    box.appendChild(p);
    var home = pages.find(function (pg) { return pg && pg.pattern === '/'; });
    if (home) {
      var a = document.createElement('a');
      a.href = '/';
      a.textContent = 'Go to home page';
      a.style.cssText = 'color:#2563eb;text-decoration:underline';
      box.appendChild(a);
    }
    rootEl.appendChild(box);
  }

  function renderError(err) {
    unmountActive();
    var rootEl = document.getElementById('root');
    if (!rootEl) return;
    rootEl.innerHTML = '';
    var box = document.createElement('div');
    box.style.cssText = 'max-width:560px;margin:48px auto;padding:20px;border:1px solid #fecaca;border-radius:10px;background:#fef2f2;color:#991b1b;font-family:system-ui,sans-serif';
    box.textContent = '[mosetta spa] ' + (err && err.message ? err.message : String(err));
    rootEl.appendChild(box);
  }

  function renderLocation(urlInput) {
    var seq = ++navSeq;
    var url = new URL(urlInput || location.href, location.href);
    var resolved = resolveRoute(url);
    if (!resolved) {
      renderNotFound(url.pathname);
      return Promise.resolve(false);
    }
    var envelope = resolved.envelope;
    return tilesHolder.prepare(envelope).then(function () {
      if (seq !== navSeq) return false;
      var rootEl = document.getElementById('root');
      if (!rootEl) throw new Error('Missing #root element');
      var rootTile = envelope.reference ? tilesHolder.getModule(envelope.reference) : null;
      if (!rootTile || rootTile.error || !rootTile.module) {
        throw rootTile && rootTile.error ? rootTile.error : new Error('Root module failed to load: ' + envelope.reference);
      }
      var rootMod = rootTile.module;
      syncHead(resolved.page);

      if (activeMount && activeRootRef === envelope.reference && typeof activeMount.render === 'function') {
        activeMount.render(envelope);
        return true;
      }

      unmountActive();
      rootEl.innerHTML = '';
      if (typeof rootMod.mount === 'function') {
        activeMount = rootMod.mount(rootEl, { tree: envelope });
        activeRootRef = envelope.reference;
        return true;
      }

      return Promise.all([
        moduleLoader.resolvePkg('react'),
        moduleLoader.resolvePkg('react-dom/client'),
        moduleLoader.resolvePkg('@mosetta/react'),
      ]).then(function (libs) {
        if (seq !== navSeq) return false;
        var React = libs[0] && (libs[0].createElement ? libs[0] : libs[0].default);
        var ReactDOMClient = libs[1] && (libs[1].createRoot ? libs[1] : libs[1].default);
        var mReact = libs[2];
        var Comp = rootMod.Component || (mReact && (mReact.DefaultRootComponent || (mReact.default && mReact.default.DefaultRootComponent)));
        if (!React || !ReactDOMClient || !Comp) {
          throw new Error('Root module has no mount() and React runtime is unavailable.');
        }
        var root = ReactDOMClient.createRoot(rootEl);
        root.render(React.createElement(Comp, { moduleTreeNode: envelope }));
        activeMount = {
          render: function (nextTree) { root.render(React.createElement(Comp, { moduleTreeNode: nextTree })); },
          unmount: function () { root.unmount(); },
        };
        activeRootRef = envelope.reference;
        return true;
      });
    }).catch(function (err) {
      if (seq === navSeq) renderError(err);
      return false;
    });
  }

  // Zero-backend bridge for @mosetta/runtime ClientRouter document requests (?__mosetta_doc=1)
  var nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var reqUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url));
      if (reqUrl) {
        var parsed = new URL(reqUrl, location.href);
        if (parsed.origin === location.origin && parsed.searchParams.has(DOC_QUERY_PARAM)) {
          var matched = resolveRoute(parsed);
          if (!matched) {
            return Promise.resolve(new Response('Not found', { status: 404 }));
          }
          return Promise.resolve(new Response(JSON.stringify(matched.envelope), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'x-mosetta-document': '1' },
          }));
        }
      }
    } catch (_e) {
      // fall through to native fetch
    }
    return nativeFetch(input, init);
  };

  function installNavigationListeners() {
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      var target = event.target;
      var anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
      if (!anchor) return;
      if (anchor.hasAttribute('download')) return;
      var targetAttr = anchor.getAttribute('target');
      if (targetAttr && targetAttr !== '_self') return;
      var href = anchor.getAttribute('href');
      if (!href || href.indexOf('#') === 0) return;

      var url;
      try { url = new URL(anchor.href, location.href); } catch (_e) { return; }
      if (url.origin !== location.origin) return;
      if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
      if (!resolveRoute(url)) return;

      event.preventDefault();
      var nextAddr = url.pathname + url.search + url.hash;
      history.pushState({ mosettaSpa: true }, '', nextAddr);
      void renderLocation(url.href).then(function () {
        if (!url.hash) window.scrollTo(0, 0);
      });
    });

    window.addEventListener('popstate', function (event) {
      if (event.state && event.state.mosetta && typeof event.state.mosetta.seq === 'number') {
        return;
      }
      void renderLocation(location.href);
    });
  }

  function boot() {
    var configReq = inlineConfig && inlineConfig.format === 'mosetta-spa-v1'
      ? Promise.resolve(inlineConfig)
      : nativeFetch(new URL('spa-config.json', localBase).href)
        .then(function (r) { return r.ok ? r.json() : {}; })
        .catch(function () { return {}; });

    configReq.then(function (cfg) {
      if (cfg && cfg.languages) languages = cfg.languages;
      var hosts = (cfg && cfg.tileHosts && typeof cfg.tileHosts === 'object') ? cfg.tileHosts : {};
      Object.keys(hosts).forEach(function (key) {
        if (typeof hosts[key] === 'string' && hosts[key]) {
          providers[key] = withSlash(hosts[key]);
        }
      });

      function fetchThreeTierCatalog(baseUrl, required) {
        return nativeFetch(new URL('index.json', baseUrl).href).then(function (r) {
          if (!r.ok) {
            if (required) throw new Error('Failed to load index.json (HTTP ' + r.status + ')');
            return null;
          }
          return r.json();
        }).then(function (idx) {
          if (!idx || !idx.palettes || typeof idx.palettes !== 'object') return [];
          var keys = [];
          Object.keys(idx.palettes).forEach(function (pkg) {
            var meta = idx.palettes[pkg];
            var versions = Array.isArray(meta && meta.versions) ? meta.versions : (meta && meta.latest ? [meta.latest] : []);
            versions.forEach(function (ver) { keys.push(pkg + '@' + ver + '/manifest.json'); });
          });
          return Promise.all(keys.map(function (mk) {
            return nativeFetch(new URL(mk, baseUrl).href)
              .then(function (mr) { return mr.ok ? mr.json() : null; })
              .then(function (m) { return (m && Array.isArray(m.entities)) ? m.entities : []; })
              .catch(function () { return []; });
          })).then(function (lists) {
            var out = [];
            lists.forEach(function (l) { for (var i = 0; i < l.length; i++) out.push(l[i]); });
            return out;
          });
        }).catch(function (err) {
          if (required) throw err;
          return [];
        });
      }

      var pagesReq = nativeFetch(new URL('pages.json', localBase).href).then(function (r) {
        if (!r.ok) throw new Error('Failed to load pages.json (HTTP ' + r.status + ')');
        return r.json();
      });
      var localCatalogReq = fetchThreeTierCatalog(localBase, true);
      var remoteCatalogReqs = Object.keys(providers).map(function (key) {
        return fetchThreeTierCatalog(providers[key], false)
          .then(function (entries) { return { key: key, entries: entries }; });
      });

      return Promise.all([pagesReq, localCatalogReq, Promise.all(remoteCatalogReqs)]);
    }).then(function (loaded) {
      pages = Array.isArray(loaded[0]) ? loaded[0] : [];
      var localEntries = Array.isArray(loaded[1]) ? loaded[1] : [];
      var remoteEntries = loaded[2];

      remoteEntries.forEach(function (item) { addCatalog(item.entries, item.key, false); });
      addCatalog(localEntries, null, true);

      installNavigationListeners();
      return renderLocation(location.href);
    }).catch(function (err) {
      renderError(err);
    });
  }

  boot();
})();
`;

/**
 * Render the catch-all client-only SPA shell HTML (`dist/public/index.html`) for `mosetta build --spa`.
 *
 * @param {{
 *   title?: string,
 *   tileHosts?: Readonly<Record<string, string>>,
 *   pages?: readonly { name: string, pattern: string, title?: string }[],
 *   languages?: { languages?: readonly string[], defaultLanguage?: string },
 * }} [options]
 */
export function renderSpaShellHtml({ title, tileHosts = {}, pages = [], languages } = {}) {
  const spaConfig = buildSpaConfig({ tileHosts, pages, languages });
  const heading = (typeof title === 'string' && title.trim())
    || spaConfig.pages.find((p) => p.pattern === '/')?.title
    || spaConfig.pages[0]?.title
    || 'Mosetta App';

  return `<!doctype html>
<html lang="${escapeHtml(spaConfig.languages.defaultLanguage)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
<style>html,body,#root{margin:0;padding:0}</style>
</head>
<body>
<div id="root"></div>
<script id="mosettaSpaConfig" type="application/json">${safeInlineJson(spaConfig)}</script>
<script>${SPA_SHELL_SCRIPT}</script>
</body>
</html>
`;
}
