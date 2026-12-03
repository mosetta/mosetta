// mosetta.build.mjs: the app's build-extension hooks. package.json#mosetta stays pure data —
// build CODE lives in this co-located convention file. Loaded per build() run with an mtime
// cache-bust (the ESM import cache is permanent, a re-import needs a fresh URL), so a dev-server
// rebuild picks up config edits without a restart. Missing file → inert config.

/** Inert form: `mosetta.build.mjs` is absent or the caller did not load it. */
export const INERT_BUILD_CONFIG = Object.freeze({
  file: null, stamp: 'none', plugins: null, esbuildOptions: null,
});

/** User esbuild plugins from `mosetta.build.mjs`, placed BEFORE framework plugins. */
export function userPluginsFor(buildConfig, target, mode) {
  return buildConfig?.plugins?.({ target, mode }) ?? [];
}

/** User esbuild options escape hatch from `mosetta.build.mjs` (sync or async). */
export async function applyEsbuildOptions(buildConfig, options, target, mode) {
  return (await buildConfig?.esbuildOptions?.(options, { target, mode })) ?? options;
}

// The protocol invariant a user plugin must not break: a client artifact is a passive
// factory registration on `globalThis.__mosetta__["<full-id>"] = [function(...), [...]]`.
export function assertFactoryArtifact(code, full, buildConfig) {
  const escaped = full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`__mosetta__\\s*\\|\\|\\s*\\{\\}\\s*\\)\\s*\\[\\s*["']${escaped}["']\\s*\\]\\s*=\\s*\\[\\s*function`);
  if (re.test(code)) return;
  const hint = buildConfig?.file && buildConfig.stamp !== 'none'
    ? ` — check your plugins in ${buildConfig.file} (reproduce without them first)`
    : '';
  throw new Error(`artifact ${full} lost its passive factory registration form${hint}`);
}
