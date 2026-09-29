import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { INERT_BUILD_CONFIG } from '@mosetta/build';

// mosetta.build.mjs: build extension hooks. `mosetta.json` is pure data, while build CODE lives in
// this co-located file. Loading cache-busts by mtime (the ESM import cache is permanent, a
// re-import needs a fresh URL) — config edits are picked up by the dev server without a restart.
//
// Lives in the CLI, not in @mosetta/build, BECAUSE this executes foreign code from a file —
// i.e. an environment capability. The build receives the result AS DATA and executes nothing
// itself; that is what kept the host port read-only.

const asFn = (v, name, file) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'function') throw new Error(`mosetta.build.mjs: \`${name}\` must be a function (${file})`);
  return v;
};

export async function loadBuildConfig(root) {
  const file = path.join(root, 'mosetta.build.mjs');
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return { ...INERT_BUILD_CONFIG, file };
  }
  const ns = await import(`${pathToFileURL(file).href}?v=${mtimeMs}`);
  const cfg = ns.default ?? {};
  if (typeof cfg !== 'object') throw new Error(`mosetta.build.mjs must default-export an object of hooks (${file})`);
  return {
    file,
    stamp: String(mtimeMs),
    clientPlugins: asFn(cfg.clientPlugins, 'clientPlugins', file),
    serverEsbuild: asFn(cfg.serverEsbuild, 'serverEsbuild', file),
    rollupOptions: asFn(cfg.rollupOptions, 'rollupOptions', file),
  };
}

/** Mirror a build snapshot to disk — also the host's side, not the build's. */
export function mirrorArtifacts(files, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of files) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}
