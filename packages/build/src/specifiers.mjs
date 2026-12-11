// External-dependency resolution + version-qualified identity.
// Single source of truth for "given a bare specifier, what artifact (full-id, file, version)
// does it build into" — shared by the closure walker (build.mjs) and the per-build external
// rewriter (output.paths in buildModules/buildDependencies).
import { builtinModules } from './nodeApi.mjs';
import { formatDepId } from '@mosetta/runtime/naming';
import { CLIENT_CONDITIONS } from './conditions.mjs';
import { applyBrowserField, applyBrowserEntry } from './browserField.mjs';
import { packageVersionOf } from './packageMeta.mjs';

// `builtinModules` is pure DATA (a list of names), not I/O: target-environment policy
// (the browser has no node builtins), not a build-host capability — hence not in the port.
export const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

// node builtins → browser shims. EMPTY on purpose: the last shim (crypto for object-hash) died
// with the legacy hashing (cache keys switched to stableStringify). The mechanism stays —
// an unshimmed builtin is warn-skipped below, and a future need slots a file back in here.
export const SHIMS = {};

// Framework runtime modules resolved specially into the closure: a component's bare
// import of '@mosetta/runtime' gets the package's ROOT (asset) surface as a dependency artifact.
// Resolved from the TOOL'S OWN installation (resolver.resolveFramework), not from the distributive.
export const FRAMEWORK_SPECIFIERS = new Set(['@mosetta/runtime']);

const SKIP_PREFIXES = ['@types/'];

// Version-qualified id of an external dependency artifact — re-exported from the
// shared naming module so the build and the runtime resolver form ids identically.
export { formatDepId };

/**
 * Resolve a bare specifier to its built-dependency identity, as seen FROM `fromDir`
 * (importer-relative resolution). Returns { specifier, full, resolvedFile, version, kind }
 * or null when it must be skipped (@types, unresolvable, or an unshimmed node builtin).
 */
export function resolveSpecifier(fileSystem, resolver, specifier, fromDir, log = () => {}) {
  if (SKIP_PREFIXES.some((p) => specifier.startsWith(p))) return null;

  let resolvedFile;
  let version;
  let kind;
  if (specifier.startsWith('cloudflare:')) {
    const err = new Error(`preflight [FORBIDDEN_IMPORT]: "${specifier}" is Cloudflare-only and forbidden in portable tiles`);
    err.code = 'FORBIDDEN_IMPORT';
    err.fatal = true;
    throw err;
  }
  if (FRAMEWORK_SPECIFIERS.has(specifier)) {
    resolvedFile = resolver.resolveFramework(specifier);
    // the version of the runtime the tool brings — a new runtime is a new artifact, never new bytes
    // under an old name
    version = packageVersionOf(fileSystem, resolvedFile);
    kind = 'framework';
  } else if (BUILTINS.has(specifier)) {
    const shim = SHIMS[specifier];
    if (!shim) {
      log(`  ! node builtin ${specifier} has no browser shim — left unresolved`);
      return null;
    }
    resolvedFile = shim;
    version = '0.0.0';
    kind = 'builtin';
  } else {
    try {
      const hit = resolver.resolve(specifier, fromDir, CLIENT_CONDITIONS);
      const entry = applyBrowserEntry(fileSystem, specifier, hit, CLIENT_CONDITIONS);
      const mapped = applyBrowserField(fileSystem, entry, CLIENT_CONDITIONS);
      // a stub as a dependency ENTRY makes no sense — such a specifier is simply skipped
      if (typeof mapped !== 'string' || mapped.startsWith('\0')) return null;
      resolvedFile = mapped;
    } catch (e) {
      // a devDep in product code is not a "reason to skip" but a configuration error with a
      // ready recipe: fail the build with an explanation instead of leaving a hole in the closure
      if (e.code === 'DEV_DEPENDENCY') throw e;
      log(`  ! unresolved ${specifier} (${e.code || e.message}) — skipped`);
      return null;
    }
    version = packageVersionOf(fileSystem, resolvedFile);
    kind = 'npm';
  }
  return { specifier, full: formatDepId(specifier, version), resolvedFile, version, kind };
}
