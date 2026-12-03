/**
 * @doc Palette showcase HTML generator
 *
 * Emits a self-contained interactive `dist/public/index.html` showcase for tile palettes when
 * `mosetta build` runs and no page already owns `index.html` (unless `--no-showcase` is passed).
 *
 * The showcase reads `./modules.json` at runtime (plus any configured `tileHostBases` for shared
 * dependencies like `react` and `@mosetta/react`), renders a searchable sidebar grouped by
 * namespace/brand, provides a one-click "Copy Palette URL" action, mounts the selected tile live
 * via an inlined `globalThis.__mosetta__` passive-factory loader, and drives a real-time settings
 * editor from each tile's JSON Schema (`descriptor.settings`).
 */

import { EMBEDDED_NAMING_SCRIPT } from './namingSnippet.mjs';

/** Escape text for HTML text nodes and double-quoted attributes. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Serialize JSON safely for embedding inside `<script type="application/json">`. */
export function safeInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Convert a tile host or `--released` catalog URL into a normalized trailing-slash base URL.
 * Returns `null` for local file paths or non-catalog URLs.
 */
export function toTileHostBase(source) {
  if (typeof source !== 'string' || !/^https?:\/\//i.test(source.trim())) return null;
  try {
    const parsed = new URL(source.trim());
    if (parsed.pathname.endsWith('/index.json')) {
      return new URL('./', parsed).href;
    }
    if (/\/v1\/palettes\/(?:@[^/]+\/[^/]+|[^/]+)\/released$/i.test(parsed.pathname)) {
      if (parsed.hostname.startsWith('api.')) {
        const domain = parsed.hostname.slice('api.'.length);
        if (domain) {
          return `${parsed.protocol}//code.${domain}${parsed.port ? `:${parsed.port}` : ''}/projects/platform/`;
        }
      }
      return null;
    }
    const clean = `${parsed.origin}${parsed.pathname}`;
    return clean.endsWith('/') ? clean : `${clean}/`;
  } catch {
    return null;
  }
}

/** Normalize a list or record of tile host base URLs into a deduplicated array of trailing-slash URLs. */
export function normalizeTileHostBases(input) {
  const raw = Array.isArray(input)
    ? input
    : input && typeof input === 'object'
      ? Object.values(input)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const base = toTileHostBase(item);
    if (base && !seen.has(base)) {
      seen.add(base);
      out.push(base);
    }
  }
  return out;
}

const SHOWCASE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-muted: #f1f5f9;
  --border: #e2e8f0;
  --text: #0f172a;
  --text-muted: #475569;
  --accent: #2563eb;
  --accent-soft: #dbeafe;
  --accent-text: #1d4ed8;
  --danger: #dc2626;
  --danger-soft: #fee2e2;
  --ok: #15803d;
  --ok-soft: #dcfce7;
  --radius: 10px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b1120;
    --surface: #111827;
    --surface-muted: #1e293b;
    --border: #273449;
    --text: #f1f5f9;
    --text-muted: #94a3b8;
    --accent: #3b82f6;
    --accent-soft: rgba(59, 130, 246, 0.18);
    --accent-text: #93c5fd;
    --danger: #f87171;
    --danger-soft: rgba(248, 113, 113, 0.15);
    --ok: #4ade80;
    --ok-soft: rgba(74, 222, 128, 0.16);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; }
.app { display: grid; grid-template-columns: 300px 1fr; grid-template-rows: 56px 1fr; height: 100vh; }
.topbar { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 18px; background: var(--surface); border-bottom: 1px solid var(--border); }
.topbar-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
.topbar-title h1 { margin: 0; font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; background: var(--surface-muted); color: var(--text-muted); border: 1px solid var(--border); }
.pill.accent { background: var(--accent-soft); color: var(--accent-text); border-color: transparent; }
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.url-hint { font-family: var(--mono); font-size: 12px; color: var(--text-muted); max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 13px; font-weight: 500; cursor: pointer; }
.btn:hover { background: var(--surface-muted); }
.btn.primary { background: var(--accent); color: #ffffff; border-color: transparent; }
.btn.primary:hover { filter: brightness(1.06); }
.btn.copied { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.sidebar { display: flex; flex-direction: column; min-height: 0; background: var(--surface); border-right: 1px solid var(--border); }
.search-box { padding: 12px; border-bottom: 1px solid var(--border); }
.search-box input { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-size: 13px; }
.search-box input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.tile-list { flex: 1; overflow-y: auto; padding: 8px 10px 18px; }
.ns-group { margin-bottom: 14px; }
.ns-header { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); }
.tile-item { width: 100%; text-align: left; display: flex; flex-direction: column; gap: 5px; padding: 9px 10px; margin-bottom: 4px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--text); cursor: pointer; }
.tile-item:hover { background: var(--surface-muted); }
.tile-item.active { background: var(--accent-soft); border-color: var(--accent); }
.tile-item-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.tile-icon { width: 18px; height: 18px; flex: 0 0 18px; object-fit: contain; border-radius: 4px; }
.tile-name { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.tile-ver { font-family: var(--mono); font-size: 11px; color: var(--text-muted); }
.tile-summary { font-size: 12px; color: var(--text-muted); line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.side-list { display: flex; flex-wrap: wrap; gap: 4px; }
.side-badge { font-family: var(--mono); font-size: 10px; padding: 1px 6px; border-radius: 4px; background: var(--surface-muted); color: var(--text-muted); }
.main { display: grid; grid-template-columns: 1fr 340px; min-height: 0; overflow: hidden; }
.preview-col { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.tile-meta-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 18px; border-bottom: 1px solid var(--border); background: var(--surface); }
.tile-meta-left { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.tile-meta-title { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; }
.tile-meta-doc { font-size: 12px; color: var(--text-muted); }
.tile-meta-id { font-family: var(--mono); font-size: 11px; color: var(--text-muted); word-break: break-all; }
.preview-wrap { flex: 1; overflow: auto; padding: 20px; background: var(--bg); }
.preview-canvas { min-height: 220px; background: #ffffff; color: #0f172a; border: 1px solid var(--border); border-radius: var(--radius); padding: 20px; overflow: auto; }
.fallback-card { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); padding: 18px; display: flex; flex-direction: column; gap: 12px; }
.fallback-banner { padding: 10px 12px; border-radius: 8px; background: var(--danger-soft); color: var(--danger); font-size: 13px; line-height: 1.45; }
.fallback-grid { display: grid; grid-template-columns: 120px 1fr; gap: 6px 12px; font-size: 12px; }
.fallback-grid dt { color: var(--text-muted); font-weight: 600; }
.fallback-grid dd { margin: 0; font-family: var(--mono); word-break: break-word; }
.fallback-json { margin: 0; padding: 12px; border-radius: 8px; background: var(--surface-muted); font-family: var(--mono); font-size: 12px; overflow: auto; max-height: 260px; }
.editor-col { display: flex; flex-direction: column; min-height: 0; border-left: 1px solid var(--border); background: var(--surface); }
.editor-header { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 1px solid var(--border); }
.editor-header h2 { margin: 0; font-size: 13px; font-weight: 600; }
.editor-body { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.field { display: flex; flex-direction: column; gap: 5px; }
.field-label { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; font-weight: 600; }
.field-type { font-family: var(--mono); font-size: 10px; color: var(--text-muted); font-weight: 400; }
.field-desc { font-size: 11px; color: var(--text-muted); line-height: 1.35; }
.field input[type="text"], .field input[type="number"], .field select, .field textarea {
  width: 100%; padding: 7px 9px; border-radius: 7px; border: 1px solid var(--border);
  background: var(--bg); color: var(--text); font-size: 13px; font-family: var(--sans);
}
.field textarea { font-family: var(--mono); font-size: 12px; min-height: 82px; resize: vertical; }
.field textarea.invalid { border-color: var(--danger); }
.field-check { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.field-error { font-size: 11px; color: var(--danger); }
.empty-state { padding: 36px 20px; text-align: center; color: var(--text-muted); }
@media (max-width: 960px) {
  .app { grid-template-columns: 1fr; grid-template-rows: 56px auto 1fr; height: auto; min-height: 100vh; }
  .sidebar { max-height: 280px; border-right: none; border-bottom: 1px solid var(--border); }
  .main { grid-template-columns: 1fr; }
  .editor-col { border-left: none; border-top: 1px solid var(--border); }
  .url-hint { display: none; }
}
`;

const SHOWCASE_SCRIPT = `
(function () {
  ${EMBEDDED_NAMING_SCRIPT}
  var cfgEl = document.getElementById('showcaseConfig');
  var config = cfgEl ? JSON.parse(cfgEl.textContent || '{}') : {};
  var localBase = new URL('./', location.href).href;
  var tileHostBases = Array.isArray(config.tileHostBases) ? config.tileHostBases : [];

  var els = {
    title: document.getElementById('paletteTitle'),
    count: document.getElementById('tileCount'),
    urlHint: document.getElementById('paletteUrlHint'),
    copyBtn: document.getElementById('copyPaletteUrlBtn'),
    search: document.getElementById('tileSearch'),
    list: document.getElementById('tileList'),
    metaBar: document.getElementById('tileMetaBar'),
    previewCanvas: document.getElementById('previewCanvas'),
    editorBody: document.getElementById('editorBody'),
    resetBtn: document.getElementById('resetSettingsBtn'),
  };

  if (els.urlHint) els.urlHint.textContent = localBase;

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  }

  if (els.copyBtn) {
    els.copyBtn.addEventListener('click', function () {
      var targetUrl = new URL('./', location.href).href;
      copyText(targetUrl).then(function () {
        els.copyBtn.textContent = 'Copied Palette URL';
        els.copyBtn.classList.add('copied');
        setTimeout(function () {
          els.copyBtn.textContent = 'Copy Palette URL';
          els.copyBtn.classList.remove('copied');
        }, 1800);
      }).catch(function () {
        window.prompt('Palette URL (tileHost):', targetUrl);
      });
    });
  }

  function withSlash(u) {
    return u.endsWith('/') ? u : u + '/';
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

  var catalogMap = new Map();
  var pkgBySpec = new Map();
  var loadedCss = new Set();

  function registerCatalog(entries, baseUrl, prefer) {
    if (!Array.isArray(entries)) return;
    var root = withSlash(baseUrl);
    for (var i = 0; i < entries.length; i++) {
      var desc = entries[i];
      if (!desc || typeof desc.id !== 'string') continue;
      if (prefer || !catalogMap.has(desc.id)) {
        catalogMap.set(desc.id, { descriptor: desc, base: root });
      }
      var parsed = __mNaming.parseDepId(desc.id);
      if (parsed) {
        var specKey = __mNaming.canonicalDepSpecifier(parsed);
        if (prefer || !pkgBySpec.has(specKey)) {
          pkgBySpec.set(specKey, desc.id);
        }
      }
    }
  }

  function resolveEntity(id) {
    var canonical = __mNaming.canonicalTileId(id);
    if (catalogMap.has(canonical)) return { id: canonical, record: catalogMap.get(canonical) };
    if (catalogMap.has(id)) return { id: id, record: catalogMap.get(id) };
    if (__mNaming.isDepId(id)) {
      var aliases = __mNaming.depAliasesOf(id);
      for (var i = 0; i < aliases.length; i++) {
        if (catalogMap.has(aliases[i])) return { id: aliases[i], record: catalogMap.get(aliases[i]) };
      }
      var parsed = __mNaming.parseDepId(id);
      if (parsed) {
        var specKey = __mNaming.canonicalDepSpecifier(parsed);
        if (pkgBySpec.has(specKey)) {
          var altId = pkgBySpec.get(specKey);
          return { id: altId, record: catalogMap.get(altId) };
        }
      }
    }
    return { id: canonical, record: null };
  }

  function createPassiveLoader() {
    var registry = (globalThis.__mosetta__ = globalThis.__mosetta__ || {});
    var urlFactories = new Map();
    var instances = new Map();
    var inFlight = new Map();

    function targetFor(idOrUrl) {
      if (typeof idOrUrl === 'string' && !__mNaming.isModuleUrl(idOrUrl)) {
        var found = resolveEntity(idOrUrl);
        var id = found.id;
        var rec = found.record;
        var base = rec ? rec.base : localBase;
        var integrity = rec && rec.descriptor ? rec.descriptor.integrity : undefined;
        var isCss = rec && rec.descriptor && rec.descriptor.reference && rec.descriptor.reference.type === 'css';
        var rawUrl = new URL(__mNaming.moduleJsPath(id), base).href;
        return { id: id, url: versionedUrl(rawUrl, integrity), integrity: integrity, isCss: Boolean(isCss), known: Boolean(rec) };
      }
      var abs = new URL(String(idOrUrl), localBase).href;
      var matched = __mNaming.extractModuleMatch(abs);
      var extracted = matched ? matched.id : null;
      var rec2 = extracted ? resolveEntity(extracted).record : null;
      return { id: extracted, url: abs, integrity: rec2 && rec2.descriptor ? rec2.descriptor.integrity : undefined, isCss: false, known: Boolean(rec2) };
    }

    function loadScript(url, integrity) {
      return new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = url;
        s.async = true;
        s.crossOrigin = 'anonymous';
        if (integrity) s.integrity = integrity;
        s.addEventListener('load', function () { resolve(); }, { once: true });
        s.addEventListener('error', function () {
          s.remove();
          reject(new Error('Failed to load module script: ' + url));
        }, { once: true });
        (document.head || document.documentElement).appendChild(s);
      });
    }

    function ensureLoaded(target) {
      if (urlFactories.has(target.url)) return Promise.resolve(urlFactories.get(target.url));
      if (target.id && Array.isArray(registry[target.id])) {
        urlFactories.set(target.url, registry[target.id]);
        return Promise.resolve(registry[target.id]);
      }
      if (!target.known && tileHostBases.length === 0 && __mNaming.isDepId(target.id)) {
        return Promise.reject(new Error('Shared package "' + target.id + '" is not hosted in this palette.'));
      }
      var pending = inFlight.get(target.url);
      if (!pending) {
        pending = loadScript(target.url, target.integrity).then(function () {
          var entry = target.id ? registry[target.id] : null;
          if (!Array.isArray(entry) || typeof entry[0] !== 'function') {
            throw new Error('Module did not register a factory on globalThis.__mosetta__: ' + (target.id || target.url));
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
          var next = targetFor(depId);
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
      if (!entry) throw new Error('Module is not loaded: ' + (target.id || target.url));
      var mod = { exports: {} };
      instances.set(target.url, mod);
      var localRequire = function (depId) {
        var next = targetFor(depId);
        if (next.isCss) return {};
        return instantiate(next);
      };
      var meta = {
        url: target.url,
        import: function (spec) { return importModule(spec); },
      };
      try {
        entry[0](localRequire, mod.exports, mod, meta);
      } catch (err) {
        instances.delete(target.url);
        throw err;
      }
      return mod.exports;
    }

    function importModule(idOrUrl) {
      var target = targetFor(idOrUrl);
      if (instances.has(target.url)) return Promise.resolve(toEsmNamespace(instances.get(target.url).exports));
      var visited = new Set([target.url]);
      return ensureGraph(target, visited).then(function () {
        return toEsmNamespace(instantiate(target));
      });
    }

    return {
      import: importModule,
      resolvePkg: function (specifier) {
        var id = pkgBySpec.get(__mNaming.canonicalDepSpecifier(specifier));
        return id ? importModule(id) : Promise.resolve(null);
      },
    };
  }

  var loader = createPassiveLoader();
  var loadedTiles = new Map();

  function installHolder() {
    globalThis.__mosettaModules__ = {
      getModule: function (ref) { return loadedTiles.get(ref) || loadedTiles.get(__mNaming.canonicalTileId(ref)); },
      loadModule: function (ref) {
        var canonical = __mNaming.canonicalTileId(ref);
        var cached = loadedTiles.get(ref) || loadedTiles.get(canonical);
        if (cached) return Promise.resolve(cached);
        return loader.import(canonical).then(
          function (ns) {
            var item = { reference: ref, module: ns.default !== undefined ? ns.default : ns };
            loadedTiles.set(ref, item);
            if (canonical !== ref) loadedTiles.set(canonical, item);
            return item;
          },
          function (error) {
            return { reference: ref, error: error };
          }
        );
      },
      prepare: function () { return Promise.resolve(); },
    };
  }

  function ensureCssUrl(url) {
    if (loadedCss.has(url)) return Promise.resolve();
    loadedCss.add(url);
    return new Promise(function (resolve) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      link.crossOrigin = 'anonymous';
      link.addEventListener('load', function () { resolve(); }, { once: true });
      link.addEventListener('error', function () { resolve(); }, { once: true });
      document.head.appendChild(link);
    });
  }

  function collectClosureIds(rootId) {
    var seen = new Set();
    var order = [];
    var queue = [rootId];
    while (queue.length > 0) {
      var found = resolveEntity(queue.shift());
      var id = found.id;
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      var deps = found.record && found.record.descriptor && Array.isArray(found.record.descriptor.dependencies)
        ? found.record.descriptor.dependencies
        : [];
      for (var i = 0; i < deps.length; i++) queue.push(deps[i]);
    }
    return order;
  }

  function ensureTileCss(rootId) {
    var ids = collectClosureIds(rootId);
    var pkgLinks = [];
    var tileLinks = [];
    ids.forEach(function (id) {
      var found = resolveEntity(id);
      if (!found.record) return;
      var desc = found.record.descriptor;
      var assets = Array.isArray(desc.assets) ? desc.assets : [];
      var isPkg = __mNaming.isDepId(id);
      var entityDir = __mNaming.entityDirOf(desc.id);
      assets.forEach(function (asset) {
        if (typeof asset === 'string' && asset.endsWith('.css')) {
          var href = versionedUrl(new URL(entityDir + '/' + asset, found.record.base).href, desc.integrity);
          (isPkg ? pkgLinks : tileLinks).push(href);
        }
      });
    });
    return Promise.all(pkgLinks.concat(tileLinks).map(ensureCssUrl));
  }

  function cloneJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_e) { return {}; }
  }

  function unwrapSchema(prop) {
    if (!prop || typeof prop !== 'object') return {};
    if (Array.isArray(prop.anyOf)) {
      var nonNull = prop.anyOf.find(function (s) { return s && s.type !== 'null'; });
      if (nonNull) return Object.assign({}, prop, nonNull);
    }
    if (Array.isArray(prop.oneOf)) {
      var nonNull2 = prop.oneOf.find(function (s) { return s && s.type !== 'null'; });
      if (nonNull2) return Object.assign({}, prop, nonNull2);
    }
    if (Array.isArray(prop.type)) {
      var primary = prop.type.find(function (t) { return t !== 'null'; }) || prop.type[0];
      return Object.assign({}, prop, { type: primary });
    }
    return prop;
  }

  function schemaDefaults(schema) {
    var result = {};
    if (!schema || typeof schema !== 'object' || !schema.properties) return result;
    Object.keys(schema.properties).forEach(function (key) {
      var prop = unwrapSchema(schema.properties[key]);
      if (Object.prototype.hasOwnProperty.call(prop, 'default')) {
        result[key] = cloneJson(prop.default);
      } else if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        result[key] = prop.enum[0];
      } else if (prop.type === 'boolean') {
        result[key] = false;
      } else if (prop.type === 'number' || prop.type === 'integer') {
        result[key] = 0;
      } else if (prop.type === 'string') {
        result[key] = '';
      } else if (prop.type === 'array') {
        result[key] = [];
      } else if (prop.type === 'object') {
        result[key] = prop.properties ? schemaDefaults(prop) : {};
      }
    });
    return result;
  }

  var state = {
    tiles: [],
    distributions: new Map(),
    sidesByTile: new Map(),
    selectedId: null,
    initialSettings: {},
    currentSettings: {},
    activeRoot: null,
    activeMode: null,
    activeDescriptor: null,
    activeModule: null,
    activeError: null,
    docCache: new Map(),
  };

  function tileGroupKey(ref) {
    return (ref.namespace || '') + '/' + (ref.name || '') + '@' + (ref.version || '');
  }

  function unmountPreview() {
    if (state.activeRoot && typeof state.activeRoot.unmount === 'function') {
      try { state.activeRoot.unmount(); } catch (_e) { /* ignore unmount error */ }
    }
    state.activeRoot = null;
    state.activeMode = null;
    els.previewCanvas.innerHTML = '';
  }

  function renderFallback(descriptor, error) {
    unmountPreview();
    var card = document.createElement('div');
    card.className = 'fallback-card';

    var banner = document.createElement('div');
    banner.className = 'fallback-banner';
    banner.textContent = 'Live preview unavailable: ' + (error && error.message ? error.message : String(error))
      + ' (Shared runtime packages like react or @mosetta/react may not be hosted alongside this palette — build with --standalone or configure tileHosts / --released URL.)';
    card.appendChild(banner);

    var dl = document.createElement('dl');
    dl.className = 'fallback-grid';
    var sides = state.sidesByTile.get(tileGroupKey(descriptor.reference || {})) || ['component'];
    var rows = [
      ['Tile ID', descriptor.id],
      ['Namespace', descriptor.reference && descriptor.reference.namespace || '-'],
      ['Version', descriptor.reference && descriptor.reference.version || '-'],
      ['Sides', sides.join(', ')],
      ['Dependencies', String((descriptor.dependencies || []).length) + ' package(s)'],
    ];
    rows.forEach(function (pair) {
      var dt = document.createElement('dt');
      dt.textContent = pair[0];
      var dd = document.createElement('dd');
      dd.textContent = pair[1];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
    card.appendChild(dl);

    var pre = document.createElement('pre');
    pre.className = 'fallback-json';
    pre.id = 'fallbackSettingsJson';
    pre.textContent = JSON.stringify(state.currentSettings, null, 2);
    card.appendChild(pre);

    els.previewCanvas.appendChild(card);
  }

  function updateFallbackSettingsJson() {
    var pre = document.getElementById('fallbackSettingsJson');
    if (pre) pre.textContent = JSON.stringify(state.currentSettings, null, 2);
  }

  function renderLivePreview() {
    var descriptor = state.activeDescriptor;
    if (!descriptor) return;
    if (state.activeError) {
      updateFallbackSettingsJson();
      return;
    }
    if (!state.activeRoot || !state.activeMode) return;
    var r = state.activeMode;
    if (r.kind === 'mosetta-react') {
      var tree = {
        id: 'showcase-root',
        reference: 'showcase-root',
        children: [{
          id: 'showcase-tile',
          reference: descriptor.id,
          settings: cloneJson(state.currentSettings),
          children: [],
        }],
      };
      state.activeRoot.render(r.React.createElement(r.DefaultRootComponent, { moduleTreeNode: tree }));
    } else if (r.kind === 'react-direct') {
      var el = r.React.createElement(
        'div',
        { className: __mNaming.cssScopeClass(descriptor.id) },
        r.React.createElement(r.Component, Object.assign({ settings: state.currentSettings }, state.currentSettings))
      );
      state.activeRoot.render(el);
    }
  }

  function renderSettingsEditor(descriptor) {
    els.editorBody.innerHTML = '';
    var schema = descriptor && descriptor.settings && typeof descriptor.settings === 'object' ? descriptor.settings : null;
    var props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    var keys = props ? Object.keys(props) : [];

    if (keys.length === 0) {
      var wrap = document.createElement('div');
      wrap.className = 'field';
      var lbl = document.createElement('div');
      lbl.className = 'field-label';
      lbl.textContent = 'Settings JSON';
      wrap.appendChild(lbl);
      var ta = document.createElement('textarea');
      ta.value = JSON.stringify(state.currentSettings, null, 2);
      var errEl = document.createElement('div');
      errEl.className = 'field-error';
      ta.addEventListener('input', function () {
        try {
          var parsed = JSON.parse(ta.value);
          ta.classList.remove('invalid');
          errEl.textContent = '';
          state.currentSettings = parsed && typeof parsed === 'object' ? parsed : {};
          renderLivePreview();
        } catch (err) {
          ta.classList.add('invalid');
          errEl.textContent = err.message;
        }
      });
      wrap.appendChild(ta);
      wrap.appendChild(errEl);
      els.editorBody.appendChild(wrap);
      return;
    }

    keys.forEach(function (key) {
      var prop = unwrapSchema(props[key]);
      var field = document.createElement('div');
      field.className = 'field';

      var labelRow = document.createElement('div');
      labelRow.className = 'field-label';
      var nameSpan = document.createElement('span');
      nameSpan.textContent = key;
      var typeSpan = document.createElement('span');
      typeSpan.className = 'field-type';
      typeSpan.textContent = Array.isArray(prop.enum) ? 'enum' : (prop.type || 'any');
      labelRow.appendChild(nameSpan);
      labelRow.appendChild(typeSpan);
      field.appendChild(labelRow);

      if (prop.description) {
        var desc = document.createElement('div');
        desc.className = 'field-desc';
        desc.textContent = prop.description;
        field.appendChild(desc);
      }

      var val = state.currentSettings[key];

      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        var sel = document.createElement('select');
        prop.enum.forEach(function (optVal) {
          var opt = document.createElement('option');
          opt.value = JSON.stringify(optVal);
          opt.textContent = String(optVal);
          if (val === optVal) opt.selected = true;
          sel.appendChild(opt);
        });
        sel.addEventListener('change', function () {
          state.currentSettings = Object.assign({}, state.currentSettings, (function () {
            var o = {};
            o[key] = JSON.parse(sel.value);
            return o;
          })());
          renderLivePreview();
        });
        field.appendChild(sel);
      } else if (prop.type === 'boolean') {
        var chkLabel = document.createElement('label');
        chkLabel.className = 'field-check';
        var chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = Boolean(val);
        chk.addEventListener('change', function () {
          var next = Object.assign({}, state.currentSettings);
          next[key] = chk.checked;
          state.currentSettings = next;
          renderLivePreview();
        });
        var txt = document.createElement('span');
        txt.textContent = chk.checked ? 'true' : 'false';
        chk.addEventListener('change', function () { txt.textContent = chk.checked ? 'true' : 'false'; });
        chkLabel.appendChild(chk);
        chkLabel.appendChild(txt);
        field.appendChild(chkLabel);
      } else if (prop.type === 'number' || prop.type === 'integer') {
        var num = document.createElement('input');
        num.type = 'number';
        if (prop.type === 'integer') num.step = '1';
        if (typeof val === 'number') num.value = String(val);
        num.addEventListener('input', function () {
          var parsed = num.value === '' ? undefined : Number(num.value);
          var next = Object.assign({}, state.currentSettings);
          next[key] = Number.isNaN(parsed) ? 0 : parsed;
          state.currentSettings = next;
          renderLivePreview();
        });
        field.appendChild(num);
      } else if (prop.type === 'array' || prop.type === 'object') {
        var ta2 = document.createElement('textarea');
        ta2.value = JSON.stringify(val !== undefined ? val : (prop.type === 'array' ? [] : {}), null, 2);
        var err2 = document.createElement('div');
        err2.className = 'field-error';
        ta2.addEventListener('input', function () {
          try {
            var parsed = JSON.parse(ta2.value);
            ta2.classList.remove('invalid');
            err2.textContent = '';
            var next = Object.assign({}, state.currentSettings);
            next[key] = parsed;
            state.currentSettings = next;
            renderLivePreview();
          } catch (err) {
            ta2.classList.add('invalid');
            err2.textContent = err.message;
          }
        });
        field.appendChild(ta2);
        field.appendChild(err2);
      } else {
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.value = val === undefined || val === null ? '' : String(val);
        inp.addEventListener('input', function () {
          var next = Object.assign({}, state.currentSettings);
          next[key] = inp.value;
          state.currentSettings = next;
          renderLivePreview();
        });
        field.appendChild(inp);
      }

      els.editorBody.appendChild(field);
    });
  }

  if (els.resetBtn) {
    els.resetBtn.addEventListener('click', function () {
      state.currentSettings = cloneJson(state.initialSettings);
      renderSettingsEditor(state.activeDescriptor);
      renderLivePreview();
    });
  }

  function renderMetaBar(descriptor, docText) {
    els.metaBar.innerHTML = '';
    if (!descriptor) return;
    var ref = descriptor.reference || {};
    var left = document.createElement('div');
    left.className = 'tile-meta-left';

    var titleRow = document.createElement('div');
    titleRow.className = 'tile-meta-title';
    if (descriptor.icon) {
      var img = document.createElement('img');
      img.className = 'tile-icon';
      img.alt = '';
      img.src = new URL(__mNaming.entityDirOf(descriptor.id) + '/' + descriptor.icon, localBase).href;
      titleRow.appendChild(img);
    }
    var nameEl = document.createElement('span');
    nameEl.textContent = (ref.namespace || '') + ' / ' + (ref.name || descriptor.id);
    titleRow.appendChild(nameEl);
    var verPill = document.createElement('span');
    verPill.className = 'pill accent';
    verPill.textContent = 'v' + (ref.version || '0.0.0');
    titleRow.appendChild(verPill);
    left.appendChild(titleRow);

    var summary = docText || (descriptor.settings && descriptor.settings.description) || '';
    if (summary) {
      var docEl = document.createElement('div');
      docEl.className = 'tile-meta-doc';
      docEl.textContent = summary;
      left.appendChild(docEl);
    }

    var idEl = document.createElement('div');
    idEl.className = 'tile-meta-id';
    idEl.textContent = descriptor.id;
    left.appendChild(idEl);

    var right = document.createElement('div');
    right.className = 'side-list';
    var sides = state.sidesByTile.get(tileGroupKey(ref)) || ['component'];
    sides.forEach(function (side) {
      var b = document.createElement('span');
      b.className = 'pill';
      b.textContent = side;
      right.appendChild(b);
    });

    els.metaBar.appendChild(left);
    els.metaBar.appendChild(right);
  }

  function extractDocSummary(markdown) {
    if (typeof markdown !== 'string') return '';
    var lines = markdown.split(/\\r?\\n/).map(function (l) { return l.trim(); });
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || line.indexOf('#') === 0 || line.indexOf('|') === 0 || line.indexOf('\`\`\`') === 0) continue;
      return line;
    }
    return '';
  }

  function loadDocSummary(descriptor) {
    if (!descriptor.doc) return Promise.resolve('');
    if (state.docCache.has(descriptor.id)) return Promise.resolve(state.docCache.get(descriptor.id));
    var url = new URL(__mNaming.entityDirOf(descriptor.id) + '/' + descriptor.doc, localBase).href;
    return fetch(url).then(function (r) { return r.ok ? r.text() : ''; }).then(function (md) {
      var sum = extractDocSummary(md);
      state.docCache.set(descriptor.id, sum);
      return sum;
    }).catch(function () { return ''; });
  }

  function loadTileSettings(descriptor) {
    if (!descriptor || descriptor.settings !== undefined) return Promise.resolve(descriptor && descriptor.settings ? descriptor.settings : null);
    if (!descriptor.hasSettings) return Promise.resolve(null);
    var parsed = __mNaming.parseBlueprintRef(descriptor.id);
    if (!parsed) return Promise.resolve(null);
    var tileBase = parsed.tile.indexOf('/') >= 0 ? parsed.tile.slice(parsed.tile.lastIndexOf('/') + 1) : parsed.tile;
    var relPath = parsed.pkg + '@' + parsed.version + '/' + parsed.tile + '/' + tileBase + '.component.json';
    return fetch(new URL(relPath, localBase).href)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (full) {
        descriptor.settings = (full && full.settings) ? full.settings : null;
        return descriptor.settings;
      })
      .catch(function () { return null; });
  }

  function selectTile(descriptor) {
    state.selectedId = descriptor.id;
    state.activeDescriptor = descriptor;
    state.activeError = null;
    if (location.hash !== '#tile=' + encodeURIComponent(descriptor.id)) {
      history.replaceState(null, '', '#tile=' + encodeURIComponent(descriptor.id));
    }
    renderSidebar();
    renderMetaBar(descriptor, '');
    loadDocSummary(descriptor).then(function (sum) {
      if (state.selectedId === descriptor.id && sum) renderMetaBar(descriptor, sum);
    });

    var defaultsFromSchema = schemaDefaults(descriptor.settings);
    state.initialSettings = cloneJson(defaultsFromSchema);
    state.currentSettings = cloneJson(defaultsFromSchema);
    renderSettingsEditor(descriptor);

    unmountPreview();
    els.previewCanvas.innerHTML = '<div class="empty-state">Loading tile preview…</div>';

    installHolder();
    Promise.all([
      loadTileSettings(descriptor),
      ensureTileCss(descriptor.id),
      loader.import(descriptor.id),
      loader.resolvePkg('react'),
      loader.resolvePkg('react-dom/client'),
      loader.resolvePkg('@mosetta/react'),
    ]).then(function (results) {
      if (state.selectedId !== descriptor.id) return;
      var loadedSettings = results[0];
      var tileNs = results[2];
      var reactNs = results[3];
      var reactDomClientNs = results[4];
      var mosettaReactNs = results[5];

      if (loadedSettings) {
        defaultsFromSchema = schemaDefaults(loadedSettings);
      }
      var mod = tileNs && tileNs.default !== undefined ? tileNs.default : tileNs;
      state.activeModule = mod;
      loadedTiles.set(descriptor.id, { reference: descriptor.id, module: mod });

      var modDefaults = mod && typeof mod.defaultSettings === 'function' ? mod.defaultSettings() : {};
      var merged = Object.assign({}, defaultsFromSchema, modDefaults && typeof modDefaults === 'object' ? modDefaults : {});
      state.initialSettings = cloneJson(merged);
      state.currentSettings = cloneJson(merged);
      renderSettingsEditor(descriptor);

      var React = reactNs && (reactNs.createElement ? reactNs : reactNs.default);
      var ReactDOMClient = reactDomClientNs && (reactDomClientNs.createRoot ? reactDomClientNs : reactDomClientNs.default);
      var DefaultRootComponent = mosettaReactNs && (mosettaReactNs.DefaultRootComponent || (mosettaReactNs.default && mosettaReactNs.default.DefaultRootComponent));

      if (!React || !ReactDOMClient || typeof ReactDOMClient.createRoot !== 'function') {
        throw new Error('Shared runtime packages (react / react-dom/client) were not found in the loaded catalog.');
      }

      els.previewCanvas.innerHTML = '';
      var mountEl = document.createElement('div');
      els.previewCanvas.appendChild(mountEl);
      var root = ReactDOMClient.createRoot(mountEl);
      state.activeRoot = root;

      if (DefaultRootComponent) {
        state.activeMode = { kind: 'mosetta-react', React: React, DefaultRootComponent: DefaultRootComponent };
      } else if (mod && typeof mod.Component === 'function') {
        state.activeMode = { kind: 'react-direct', React: React, Component: mod.Component };
      } else {
        throw new Error('Tile does not export a renderable Component.');
      }
      renderLivePreview();
    }).catch(function (err) {
      if (state.selectedId !== descriptor.id) return;
      state.activeError = err;
      renderFallback(descriptor, err);
    });
  }

  function renderSidebar() {
    var query = (els.search && els.search.value || '').trim().toLowerCase();
    var filtered = state.tiles.filter(function (desc) {
      if (!query) return true;
      var ref = desc.reference || {};
      var summary = (desc.settings && desc.settings.description) || '';
      var hay = [desc.id, ref.namespace, ref.name, ref.version, summary].join(' ').toLowerCase();
      return hay.indexOf(query) >= 0;
    });

    if (els.count) els.count.textContent = filtered.length + ' tile' + (filtered.length === 1 ? '' : 's');
    els.list.innerHTML = '';
    if (filtered.length === 0) {
      els.list.innerHTML = '<div class="empty-state">No public component tiles match.</div>';
      return;
    }

    var groups = new Map();
    filtered.forEach(function (desc) {
      var ns = (desc.reference && desc.reference.namespace) || 'default';
      if (!groups.has(ns)) groups.set(ns, []);
      groups.get(ns).push(desc);
    });

    Array.from(groups.keys()).sort().forEach(function (ns) {
      var dist = state.distributions.get(ns);
      var groupEl = document.createElement('div');
      groupEl.className = 'ns-group';

      var header = document.createElement('div');
      header.className = 'ns-header';
      var hLeft = document.createElement('span');
      hLeft.textContent = (dist && dist.title) || ns;
      var hRight = document.createElement('span');
      hRight.textContent = (dist && dist.reference && dist.reference.version) ? ('v' + dist.reference.version) : String(groups.get(ns).length);
      header.appendChild(hLeft);
      header.appendChild(hRight);
      groupEl.appendChild(header);

      groups.get(ns).forEach(function (desc) {
        var ref = desc.reference || {};
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tile-item' + (state.selectedId === desc.id ? ' active' : '');
        btn.addEventListener('click', function () { selectTile(desc); });

        var top = document.createElement('div');
        top.className = 'tile-item-top';
        if (desc.icon) {
          var icon = document.createElement('img');
          icon.className = 'tile-icon';
          icon.alt = '';
          icon.src = new URL(__mNaming.entityDirOf(desc.id) + '/' + desc.icon, localBase).href;
          top.appendChild(icon);
        }
        var nameSpan = document.createElement('span');
        nameSpan.className = 'tile-name';
        nameSpan.textContent = ref.name || desc.id;
        var verSpan = document.createElement('span');
        verSpan.className = 'tile-ver';
        verSpan.textContent = 'v' + (ref.version || '0.0.0');
        top.appendChild(nameSpan);
        top.appendChild(verSpan);
        btn.appendChild(top);

        var summary = (desc.settings && desc.settings.description) || '';
        if (summary) {
          var sumEl = document.createElement('div');
          sumEl.className = 'tile-summary';
          sumEl.textContent = summary;
          btn.appendChild(sumEl);
        }

        var sides = state.sidesByTile.get(tileGroupKey(ref)) || ['component'];
        var sidesEl = document.createElement('div');
        sidesEl.className = 'side-list';
        sides.forEach(function (side) {
          var badge = document.createElement('span');
          badge.className = 'side-badge';
          badge.textContent = side;
          sidesEl.appendChild(badge);
        });
        btn.appendChild(sidesEl);

        groupEl.appendChild(btn);
      });

      els.list.appendChild(groupEl);
    });
  }

  if (els.search) {
    els.search.addEventListener('input', renderSidebar);
  }

  function fetchStoreCatalog(baseUrl, required) {
    return fetch(new URL('index.json', withSlash(baseUrl)).href).then(function (res) {
      if (!res.ok) {
        if (required) throw new Error('Failed to fetch ./index.json (HTTP ' + res.status + ')');
        return null;
      }
      return res.json();
    }).then(function (idx) {
      if (!idx || !idx.palettes || typeof idx.palettes !== 'object') return [];
      var keys = [];
      Object.keys(idx.palettes).forEach(function (pkg) {
        var meta = idx.palettes[pkg];
        if (meta && meta.latest) keys.push(pkg + '@' + meta.latest + '/manifest.json');
      });
      return Promise.all(keys.map(function (mk) {
        return fetch(new URL(mk, withSlash(baseUrl)).href)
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

  function boot() {
    var localCatalogReq = fetchStoreCatalog(localBase, true);
    var hostReqs = tileHostBases.map(function (base) {
      return fetchStoreCatalog(base, false)
        .then(function (entries) { return { base: base, entries: entries }; });
    });

    Promise.all([localCatalogReq, Promise.all(hostReqs)]).then(function (all) {
      var localEntries = Array.isArray(all[0]) ? all[0] : [];
      var hostResults = all[1];

      hostResults.forEach(function (hr) { registerCatalog(hr.entries, hr.base, false); });
      registerCatalog(localEntries, localBase, true);

      var sideOrder = { component: 0, editor: 1, script: 2, server: 3 };
      localEntries.forEach(function (entry) {
        if (!entry || !entry.reference) return;
        var ref = entry.reference;
        if (ref.type === 'distribution' && ref.namespace) {
          state.distributions.set(ref.namespace, entry);
        }
        if (ref.type === 'component' || ref.type === 'editor' || ref.type === 'script' || ref.type === 'server') {
          var key = tileGroupKey(ref);
          var list = state.sidesByTile.get(key) || [];
          if (list.indexOf(ref.type) === -1) list.push(ref.type);
          list.sort(function (a, b) { return (sideOrder[a] || 9) - (sideOrder[b] || 9); });
          state.sidesByTile.set(key, list);
        }
      });

      state.tiles = localEntries
        .filter(function (entry) {
          return entry && entry.reference && entry.reference.type === 'component' && !entry.internal;
        })
        .sort(function (a, b) {
          var an = (a.reference.namespace || '') + '/' + (a.reference.name || '');
          var bn = (b.reference.namespace || '') + '/' + (b.reference.name || '');
          return an.localeCompare(bn);
        });

      renderSidebar();

      if (state.tiles.length === 0) {
        els.previewCanvas.innerHTML = '<div class="empty-state">No public component tiles were found in ./index.json.</div>';
        return;
      }

      var hashMatch = /^#tile=(.+)$/.exec(location.hash || '');
      var requested = hashMatch ? decodeURIComponent(hashMatch[1]) : null;
      var initial = state.tiles.find(function (t) { return t.id === requested; }) || state.tiles[0];
      selectTile(initial);
    }).catch(function (err) {
      els.list.innerHTML = '<div class="empty-state">Could not load ./index.json</div>';
      els.previewCanvas.innerHTML = '';
      var card = document.createElement('div');
      card.className = 'fallback-card';
      var banner = document.createElement('div');
      banner.className = 'fallback-banner';
      banner.textContent = String(err && err.message ? err.message : err);
      card.appendChild(banner);
      els.previewCanvas.appendChild(card);
    });
  }

  boot();
})();
`;

/**
 * Render the self-contained interactive palette showcase HTML (`dist/public/index.html`).
 *
 * @param {{
 *   title?: string,
 *   brand?: string,
 *   tileHostBases?: readonly string[] | Readonly<Record<string, string>>,
 * }} [options]
 */
export function renderShowcaseHtml({ title, brand, tileHostBases } = {}) {
  const heading = (typeof title === 'string' && title.trim())
    || (typeof brand === 'string' && brand.trim())
    || 'Mosetta Palette Showcase';
  const normalizedBases = normalizeTileHostBases(tileHostBases);
  const config = {
    title: heading,
    ...(brand ? { brand } : {}),
    ...(normalizedBases.length ? { tileHostBases: normalizedBases } : {}),
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)} — Mosetta Showcase</title>
<style>${SHOWCASE_STYLES}</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="topbar-title">
      <h1 id="paletteTitle">${escapeHtml(heading)}</h1>
      <span class="pill" id="tileCount">0 tiles</span>
    </div>
    <div class="topbar-actions">
      <span class="url-hint" id="paletteUrlHint"></span>
      <button type="button" class="btn primary" id="copyPaletteUrlBtn">Copy Palette URL</button>
    </div>
  </header>
  <aside class="sidebar">
    <div class="search-box">
      <input id="tileSearch" type="search" placeholder="Search tiles…" aria-label="Search tiles">
    </div>
    <div class="tile-list" id="tileList"></div>
  </aside>
  <main class="main">
    <section class="preview-col">
      <div class="tile-meta-bar" id="tileMetaBar"></div>
      <div class="preview-wrap">
        <div class="preview-canvas" id="previewCanvas">
          <div class="empty-state">Select a tile to preview.</div>
        </div>
      </div>
    </section>
    <aside class="editor-col">
      <div class="editor-header">
        <h2>Settings</h2>
        <button type="button" class="btn" id="resetSettingsBtn">Reset</button>
      </div>
      <div class="editor-body" id="editorBody"></div>
    </aside>
  </main>
</div>
<script id="showcaseConfig" type="application/json">${safeInlineJson(config)}</script>
<script>${SHOWCASE_SCRIPT}</script>
</body>
</html>
`;
}
