import { projectTsconfig } from './projectTsconfig.mjs';
import { path } from './nodeApi.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';

/**
 * Bundling the tenant's `mosetta.build.mjs` FOR PHASE 2 of recomposition.
 *
 * The config is foreign code and is NOT executed here: only bundled into one ESM module with
 * the same compatibility set as the monoliths (builtin shims, node:* external, patches). ONLY
 * the runner's composition makes it executable — the module lands in the phase-2 isolate's
 * bundle under the name CONFIG_MODULE, and the action imports it from the bundle.
 *
 * The config's closure is already in the body: the scanner collects seeds from
 * mosetta.build.mjs itself too (SOURCE_EXTENSIONS includes .mjs), so its dependencies arrive
 * normally. A non-portable config (node natives, unresolvable imports) fails here with a
 * bundling error — it goes into the text of the loud refusal.
 */

export const CONFIG_MODULE = 'mosetta.config.js';

export async function bundleBuildConfig(fileSystem, resolver, { engine, root, frameworkDir }) {
  const file = path.join(root, 'mosetta.build.mjs');
  const result = await engine.bundle({
    ...projectTsconfig(fileSystem, root, file, null, resolver),
    entryPoints: [file],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    absWorkingDir: root,
    plugins: [
      monolithCompat(fileSystem, resolver),
      portResolveEsbuild(fileSystem, resolver, frameworkDir, MONOLITH_CONDITIONS),
    ],
    ...monolithCompatOptions(),
  });
  return result.outputFiles.find((f) => !f.path.endsWith('.map')).text;
}

const asFn = (v, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'function') throw new Error(`mosetta.build.mjs: \`${name}\` must be a function`);
  return v;
};

/** Hooks from an ALREADY IMPORTED (by composition) config module — same shape as the CLI's loadBuildConfig. */
export function buildConfigFrom(ns) {
  const cfg = ns?.default ?? {};
  if (typeof cfg !== 'object') throw new Error('mosetta.build.mjs must default-export an object of hooks');
  return {
    file: 'mosetta.build.mjs',
    stamp: 'recomposed', // the composition's identity already includes the config module's hash
    plugins: asFn(cfg.plugins, 'plugins'),
    esbuildOptions: asFn(cfg.esbuildOptions, 'esbuildOptions'),
  };
}
