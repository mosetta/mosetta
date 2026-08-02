// Canonical name encoding + external-dependency identity.
// Pure & browser-safe (no imports) — single source of truth shared by the build (src/*) and
// the runtime resolver (runtime/resolver.js), so they can never disagree on how ids are formed.

export const normalizeSpecifier = (s) => s.replace(/^@/, 'a_').replace(/[\\/]/g, '_');

export const normalizeVersion = (v) => String(v).trim().replace(/[^a-zA-Z0-9]/g, '_');

// Version-qualified id of an external dependency artifact: identity is (specifier, version).
export const dependencyFullId = (specifier, version) =>
  `_ns_package_t_package_n_${normalizeSpecifier(specifier)}_v_${normalizeVersion(version)}`;

const DEP_PREFIX = '_ns_package_t_package_n_';

// Split a dependency full-id back into its normalized parts (version = last `_v_` segment,
// which is unambiguous because a normalized version never itself contains `_v_`).
export function parseDependencyFullId(id) {
  if (typeof id !== 'string' || !id.startsWith(DEP_PREFIX)) return null;
  const body = id.slice(DEP_PREFIX.length);
  const i = body.lastIndexOf('_v_');
  if (i < 0) return null;
  return { normSpecifier: body.slice(0, i), normVersion: body.slice(i + 3) };
}

export const isDependencyFullId = (id) => parseDependencyFullId(id) !== null;
