/**
 * @doc Passive factory loader
 *
 * Unified module loader shared by browsers and SSR isolates. Build artifacts register themselves
 * passively on `globalThis.__mosetta__[id] = [factory, deps]` in esbuild's CJS factory format, so
 * script evaluation order never matters and no code executes until linked.
 *
 * Dependency specifiers resolve deterministically by formula (`createResolver` / `versionedUrl`)
 * without browser import maps, supporting multiple tile hosts and per-page version policies in the
 * same global registry. Only pure `[factory, deps]` tuples live in `globalThis.__mosetta__`;
 * instantiated `exports`, version policies, and in-flight script tracking stay scoped per
 * `createModuleLoader()` instance.
 *
 * In the browser, `createBrowserScriptLoader()` loads `<script async>` elements with native
 * Subresource Integrity (`script.integrity` and `crossOrigin = 'anonymous'`) when hashes are
 * provided. Dynamic `import()` calls inside tile code run through `__meta.import()`, wrapping CJS
 * exports into an ESM-compatible namespace (`toEsmNamespace`).
 */
// Unified factory module loader. Replaces SystemJS in the browser AND MiniSystem in
// SSR isolates with one ~150-line runtime.
//
// Artifacts are order-independent passive registrations on `globalThis.__mosetta__`:
//   (globalThis.__mosetta__ = globalThis.__mosetta__ || {})["<full-id>"] = [factory, deps];
//
// The registry holds ONLY pure `[factory, deps]` tuples; instantiated `exports`, version policies
// and script-loading state live per loader instance — multiple linkers with different version
// policies (e.g. an SSR site isolate) safely read the same `globalThis.__mosetta__` map.
import {
  canonicalDepSpecifier,
  createResolver,
  depAliasesOf,
  extractModuleMatch,
  versionedUrl,
} from './resolver.js';
import {
  formatTileId,
  isDepId,
  isModuleUrl,
  parseBlueprintRef,
  parseDepId,
  tileArtifactPath,
} from './naming.js';

export const FACTORY_REGISTRY_GLOBAL = '__mosetta__';
export const LOADER_GLOBAL = '__mosettaLoader__';

const SUB_PREFIX = 'mosetta-sub:';

/** Extract canonical module ID (`<pkg>@<ver>/<tile>/<facet>` or `deps/<spec>@<ver>`) from URL, or null. */
export function extractModuleIdFromUrl(url) {
  const match = extractModuleMatch(url);
  return match ? match.id : null;
}

const esmNsCache = new WeakMap();

/**
 * Wrap a CJS module's `exports` into an ESM-compatible namespace for `loader.import()` and
 * dynamic `__meta.import()`:
 * - ESM-compiled artifacts already carry `__esModule: true` and `.default` (when default-exported).
 * - Pure CJS artifacts expose `default: exp` alongside live getters for own enumerable properties.
 */
export function toEsmNamespace(exp) {
  if (exp && typeof exp === 'object' && exp.__esModule) return exp;
  if (exp && (typeof exp === 'object' || typeof exp === 'function')) {
    const cached = esmNsCache.get(exp);
    if (cached) return cached;
    const ns = Object.create(null);
    Object.defineProperty(ns, 'default', { enumerable: true, value: exp });
    for (const key of Object.keys(exp)) {
      if (key === 'default') continue;
      Object.defineProperty(ns, key, {
        enumerable: true,
        get: () => exp[key],
      });
    }
    Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
    esmNsCache.set(exp, ns);
    return ns;
  }
  return { default: exp };
}

/** Browser script transport with native SRI (`script.integrity` + `crossOrigin = 'anonymous'`). */
export function createBrowserScriptLoader() {
  return (url, integrity) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    if (integrity) {
      script.integrity = integrity;
      script.crossOrigin = 'anonymous';
    }
    const cleanup = () => {
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      script.remove();
      reject(new Error(`[mosetta] failed to load script: ${url}`));
    };
    script.addEventListener('load', onLoad);
    script.addEventListener('error', onError);
    (document.head || document.documentElement).appendChild(script);
  });
}

/**
 * Create a module loader instance.
 * - With `loadScript`: browser / file-backed async loader (loads missing scripts & eager deps in parallel).
 * - Without `loadScript`: SSR isolate mode (reads already-composed factories from `globalThis.__mosetta__`).
 */
export function createModuleLoader({
  base = '',
  config,
  warn,
  integrityOf,
  baseOf,
  substitutions,
  loadScript,
  beforeLoad,
  registry,
} = {}) {
  const resolver = createResolver({ base, config, warn, integrityOf, baseOf });
  const getRegistry = () => {
    if (registry) return registry;
    const g = globalThis;
    if (!g[FACTORY_REGISTRY_GLOBAL]) g[FACTORY_REGISTRY_GLOBAL] = {};
    return g[FACTORY_REGISTRY_GLOBAL];
  };

  // Factory captured per concrete URL (preserves multi-provider isolation when two providers serve
  // distinct builds of an unpinned package under the same full-id).
  const urlFactories = new Map();
  // Instantiated CJS `module` objects keyed by resolved URL (or substitution key).
  const instances = new Map();
  // In-flight script loads keyed by URL (dedupes concurrent loads; deleted on failure for retry).
  const inFlight = new Map();
  // Optional mutable beforeLoad hook (bootstrap attaches descriptor discovery after initial prolog).
  let beforeLoadHook = beforeLoad || null;

  function lookupRegistered(reg, id) {
    if (!id) return null;
    if (reg[id]) return reg[id];
    if (isDepId(id)) {
      for (const alias of depAliasesOf(id)) {
        if (reg[alias]) return reg[alias];
      }
    }
    return null;
  }

  function resolveTarget(idOrUrl, parentUrl, explicitIntegrity) {
    if (substitutions && isDepId(idOrUrl)) {
      const parsed = parseDepId(idOrUrl);
      if (parsed) {
        const canonical = canonicalDepSpecifier(parsed);
        const subKey = substitutions.has(parsed.specifier)
          ? parsed.specifier
          : (substitutions.has(canonical) ? canonical : null);
        if (subKey) {
          return {
            kind: 'sub',
            key: `${SUB_PREFIX}${subKey}`,
            sub: substitutions.get(subKey),
          };
        }
      }
    }

    const dep = resolver.resolve(idOrUrl, parentUrl);
    if (dep) {
      return {
        kind: 'module',
        id: dep.target,
        url: dep.url,
        integrity: explicitIntegrity || dep.integrity,
      };
    }

    const parsedTile = typeof idOrUrl === 'string' && !isModuleUrl(idOrUrl)
      ? parseBlueprintRef(idOrUrl)
      : null;
    if (parsedTile) {
      const id = formatTileId(parsedTile);
      const root = (baseOf && (baseOf(id) ?? baseOf(idOrUrl)))
        || (parentUrl ? extractModuleMatch(parentUrl)?.root : null)
        || base;
      const integrity = explicitIntegrity
        || (integrityOf ? (integrityOf(id) ?? integrityOf(idOrUrl)) : undefined);
      const rel = tileArtifactPath(parsedTile) ?? `${id}.js`;
      const rawUrl = root ? new URL(rel, root).href : rel;
      return {
        kind: 'module',
        id,
        url: versionedUrl(rawUrl, integrity),
        integrity,
      };
    }

    const url = base ? new URL(idOrUrl, parentUrl || base).href : String(idOrUrl);
    const id = extractModuleIdFromUrl(url);
    let integrity = explicitIntegrity;
    if (!integrity && id && integrityOf) {
      integrity = integrityOf(id);
      if (integrity === undefined && isDepId(id)) {
        for (const alias of depAliasesOf(id)) {
          integrity = integrityOf(alias);
          if (integrity !== undefined) break;
        }
      }
    }
    return { kind: 'module', id, url, integrity };
  }

  function lookupFactory(id, url) {
    const byUrl = urlFactories.get(url);
    if (byUrl) return byUrl;
    return lookupRegistered(getRegistry(), id);
  }

  async function ensureLoaded(id, url, integrity) {
    const existing = lookupFactory(id, url);
    if (existing) {
      if (!urlFactories.has(url)) urlFactories.set(url, existing);
      return existing;
    }
    if (!loadScript) {
      throw new Error(`module is not composed into this isolate: ${id || url}`);
    }
    let pending = inFlight.get(url);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => loadScript(url, integrity))
        .then(() => {
          const entry = lookupRegistered(getRegistry(), id);
          if (!Array.isArray(entry) || typeof entry[0] !== 'function') {
            throw new Error(`[mosetta] module did not register factory: ${id || url}`);
          }
          urlFactories.set(url, entry);
          return entry;
        })
        .catch((err) => {
          inFlight.delete(url);
          throw err;
        });
      inFlight.set(url, pending);
    }
    return pending;
  }

  async function ensureGraphLoaded(id, url, integrity, visited) {
    if (beforeLoadHook && id) {
      await beforeLoadHook(id, url);
      const refreshed = resolveTarget(id, url, integrity);
      if (refreshed.kind === 'module') {
        url = refreshed.url;
        integrity = refreshed.integrity;
      }
    }
    const entry = await ensureLoaded(id, url, integrity);
    const deps = Array.isArray(entry[1]) ? entry[1] : [];
    if (!deps.length) return;
    await Promise.all(deps.map(async (depId) => {
      if (beforeLoadHook) await beforeLoadHook(depId, url);
      const target = resolveTarget(depId, url);
      if (target.kind === 'sub') return;
      if (visited.has(target.url)) return;
      visited.add(target.url);
      await ensureGraphLoaded(target.id, target.url, target.integrity, visited);
    }));
  }

  function instantiate(id, url) {
    const cached = instances.get(url);
    if (cached) return cached.exports;
    const entry = lookupFactory(id, url);
    if (!entry) {
      throw new Error(`module is not loaded: ${id || url}`);
    }
    const [factory] = entry;
    const mod = { exports: {} };
    // Register BEFORE executing so circular references see the module object.
    instances.set(url, mod);

    const localRequire = (depId) => {
      const target = resolveTarget(depId, url);
      if (target.kind === 'sub') return target.sub;
      return instantiate(target.id, target.url);
    };

    const meta = {
      url,
      import: (spec) => importModule(spec, url),
    };

    try {
      factory(localRequire, mod.exports, mod, meta);
    } catch (err) {
      instances.delete(url);
      throw err;
    }
    return mod.exports;
  }

  async function importModule(idOrUrl, parentUrl, explicitIntegrity) {
    if (beforeLoadHook && typeof idOrUrl === 'string' && !isModuleUrl(idOrUrl)) {
      const parsedTile = parseBlueprintRef(idOrUrl);
      await beforeLoadHook(parsedTile ? formatTileId(parsedTile) : idOrUrl, parentUrl);
    }
    const target = resolveTarget(idOrUrl, parentUrl, explicitIntegrity);
    if (target.kind === 'sub') return toEsmNamespace(target.sub);
    if (instances.has(target.url)) return toEsmNamespace(instances.get(target.url).exports);
    const visited = new Set([target.url]);
    await ensureGraphLoaded(target.id, target.url, target.integrity, visited);
    return toEsmNamespace(instantiate(target.id, target.url));
  }

  return {
    resolver,
    resolve(idOrUrl, parentUrl) {
      const t = resolveTarget(idOrUrl, parentUrl);
      return t.kind === 'sub' ? t.key : t.url;
    },
    import: importModule,
    setBeforeLoad(fn) {
      beforeLoadHook = fn || null;
    },
  };
}

const bootedScripts = new WeakSet();

/**
 * Discover and boot all `<script type="mosetta-module" src="...">` entry tags in the document.
 * Runs immediately for tags already parsed and again on `DOMContentLoaded` if still loading.
 */
export function bootMosettaScripts(loader) {
  if (typeof document === 'undefined') return;
  const run = () => {
    for (const el of document.querySelectorAll('script[type="mosetta-module"]')) {
      if (bootedScripts.has(el)) continue;
      const src = el.getAttribute('src');
      if (!src) continue;
      bootedScripts.add(el);
      const url = new URL(src, document.baseURI).href;
      const integrity = el.getAttribute('integrity') || undefined;
      void loader.import(url, undefined, integrity).catch((err) => {
        console.error('[mosetta] failed to boot entry script:', url, err);
      });
    }
  };
  run();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run, { once: true });
  }
}
