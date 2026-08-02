// Runtime dependency resolver. Replaces the enumerated import map: id→URL is a pure
// formula over the version-qualified full-id, so the only real data is policy (singleton/pin).
// The resolver is package-agnostic: it bakes in NO package names. Version-alignment policy is data,
// supplied by the caller — it lives in the app node's settings in the page tree (content-manager
// configured in the editor), not in this runtime.
import {
  normalizeSpecifier,
  normalizeVersion,
  dependencyFullId,
  parseDependencyFullId,
  isDependencyFullId,
} from './naming.js';

// Distributive root of the importer: artifacts live at <root>/{modules,dependencies,runtime}/...
// Derived from parentUrl so an ISOLATED dep resolves against its importer's OWN provider
// (multi-provider co-location), falling back to a configured base for top-level imports (no parent).
function providerRootOf(parentUrl, fallbackBase) {
  if (parentUrl) {
    let best = -1;
    for (const seg of ['/modules/', '/runtime/']) {
      const i = parentUrl.lastIndexOf(seg);
      if (i > best) best = i;
    }
    if (best >= 0) return parentUrl.slice(0, best + 1); // keep the leading slash → ends with '/'
  }
  return fallbackBase;
}

// Apply version policy to an incoming dep full-id. Returns the canonical full-id to load plus flags:
// - singleton: must be ONE instance per page → resolve against the host origin (base), not parentUrl.
// - version remap (pin/version): every version of the pkg collapses to the canonical one.
// A pkg absent from `shared` is isolatable: identity + co-located origin (multiple versions coexist).
function applyPolicy(id, shared) {
  const parsed = parseDependencyFullId(id);
  if (!parsed) return { target: id, singleton: false };
  for (const key of Object.keys(shared)) {
    if (parsed.normSpecifier !== normalizeSpecifier(key)) continue;
    const rule = shared[key] || {};
    const ver = rule.pin || rule.version; // explicit canonical version, if declared
    return {
      target: ver ? dependencyFullId(key, ver) : id,
      singleton: rule.singleton === true,
      key,
      requested: parsed.normVersion,
      canonical: ver ? normalizeVersion(ver) : parsed.normVersion,
    };
  }
  return { target: id, singleton: false };
}

/**
 * Create a resolver. `base` is the host distributive root (where the page/app module is served) —
 * SINGLETONS always resolve against it so every component, regardless of its own provider origin,
 * shares one instance. `config` is `{ shared }`. `setConfig` lets the bootstrap refine policy before
 * importing page modules.
 *
 * @param {{ base?: string, config?: { shared?: Record<string, unknown> }, warn?: (m: string) => void }} [options]
 */
export function createResolver({ base, config, warn = (m) => console.warn(m) } = {}) {
  let shared = { ...(config && config.shared) };
  const warned = new Set();

  function maybeWarn(p, parentUrl) {
    if (p.requested === p.canonical) return;
    const k = `${p.key}:${p.requested}->${p.canonical}`;
    if (warned.has(k)) return;
    warned.add(k);
    const major = (v) => v.split('_')[0];
    const sev = major(p.requested) !== major(p.canonical)
      ? 'major mismatch — likely incompatible'
      : 'version substitution';
    const dot = (v) => v.replace(/_/g, '.');
    warn(`[distrojs] singleton ${p.key}: ${dot(p.requested)} → ${dot(p.canonical)} (${sev})`
      + (parentUrl ? ` for ${parentUrl}` : ''));
  }

  return {
    setConfig(cfg) {
      shared = { ...(cfg && cfg.shared) };
    },
    get shared() {
      return shared;
    },
    // returns a resolved URL for a dep full-id, or null if `id` is not ours (caller falls back)
    resolveUrl(id, parentUrl) {
      if (!isDependencyFullId(id)) return null;
      const p = applyPolicy(id, shared);
      // singleton → canonical HOST origin (base) so cross-provider components dedup to one instance;
      // isolated/pinned-non-singleton → co-located with the importer's provider.
      const root = p.singleton ? base : providerRootOf(parentUrl, base);
      if (p.singleton) maybeWarn(p, parentUrl);
      return new URL(`modules/${p.target}/${p.target}.js`, root).href;
    },
  };
}

// Install the resolver as a SystemJS `resolve` hook (instance-level, leaves other instances alone).
export function installResolver(System, opts = {}) {
  const resolver = createResolver(opts);
  const orig = System.resolve.bind(System);
  System.resolve = (id, parentUrl) => {
    const url = resolver.resolveUrl(id, parentUrl);
    return url !== null ? url : orig(id, parentUrl);
  };
  return resolver;
}
