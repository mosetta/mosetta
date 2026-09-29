// mosetta.build.mjs: the app's build-extension hooks. mosetta.json stays pure data —
// build CODE lives in this co-located convention file. Loaded per build() run with an mtime
// cache-bust (the ESM import cache is permanent, a re-import needs a fresh URL), so a dev-server
// rebuild picks up config edits without a restart. Missing file → inert config.

/** Inert form: `mosetta.build.mjs` is absent or the caller did not load it. */
export const INERT_BUILD_CONFIG = Object.freeze({
  file: null, stamp: 'none', clientPlugins: null, serverEsbuild: null, rollupOptions: null,
});


// The protocol invariant a user plugin must not break: a client artifact is a
// NAMED System.register — the runtime links artifacts by these string names. Checked after every
// generate; quote-agnostic (production minify normalizes quotes).
export function assertNamedRegister(code, full, buildConfig) {
  const re = new RegExp(`System\\.register\\(\\s*["']${full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`);
  if (re.test(code)) return;
  const hint = buildConfig?.file && buildConfig.stamp !== 'none'
    ? ` — check your plugins in ${buildConfig.file} (reproduce without them first)`
    : '';
  throw new Error(`artifact ${full} lost its named System.register form${hint}`);
}
