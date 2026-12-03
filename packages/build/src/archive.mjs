import { path } from './nodeApi.mjs';
import { parseTar, gunzip } from '@mosetta/tar';
import { MemoryFileSystem } from './memoryFileSystem.mjs';
import { PackagesResolver } from './packagesResolver.mjs';
import { scanCatalog, scanToolingCatalog, BUILD_CONFIG_FILE } from './scanner.mjs';
import { build, INERT_BUILD_CONFIG } from './build.mjs';
import { bundleBuildConfig } from './configBundle.mjs';

export { CONFIG_MODULE, bundleBuildConfig, buildConfigFrom } from './configBundle.mjs';
export { BUILD_CONFIG_FILE } from './scanner.mjs';

/**
 * The build-action body — ONE BINARY tar container, no text encoding:
 *
 *   scan.json      — manifest: { root, frameworkDir, framework, mode, unpack: [{entry,dir,strip}] }
 *   sources.tgz    — distributive sources (+ its lock) — the form GitHub serves them in
 *   packages/*.tgz — archives of the closure's packages — the form the registry serves them in
 *   meta.tgz       — package.json/locks of the walk-up contexts (ancestors of the root)
 *
 * The outer container is NOT compressed (its entries are already gzip) — the platform
 * concatenates ready-made archives without repacking anything. Each entry unpacks into the
 * memory FS at its `dir` (virtual paths mirror the layout relative to the lock — the graph's
 * relative paths match the disk, so the artifacts are byte-identical). `strip` cuts the top
 * name segments (a GitHub archive's `<repo>-<sha>/` folder, an npm package's `package/`).
 *
 * From there it is exactly the CLI pipeline: scan (lock + sources, already INSIDE the isolate) →
 * catalog-backed resolver → build(). `mosetta.build.mjs` is NOT executed here by construction
 * (executing a foreign file is an environment capability): the config is always INERT, and a
 * distributive with node plugins is built the traditional way.
 */

export { MemoryFileSystem } from './memoryFileSystem.mjs';
export { parseTar, writeTar, gzip, gunzip } from '@mosetta/tar';

export const SCAN_ENTRY = 'scan.json';

const stripSegments = (name, n) => name.split('/').slice(n).join('/');

/** Unpack the container: { manifest, fileSystem } — a memory FS with the build's virtual world. */
export async function unpackArchive(bytes) {
  const outer = parseTar(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const byName = new Map(outer.map((e) => [e.name, e]));
  const scanEntry = byName.get(SCAN_ENTRY);
  if (!scanEntry) throw new Error(`container has no ${SCAN_ENTRY} — this is not a build-action body`);
  const manifest = JSON.parse(new TextDecoder().decode(scanEntry.data));
  const fileSystem = new MemoryFileSystem();
  for (const u of manifest.unpack ?? []) {
    const entry = byName.get(u.entry);
    if (!entry) throw new Error(`manifest declares ${u.entry}, but the container has no such entry`);
    for (const f of parseTar(await gunzip(entry.data))) {
      const rel = stripSegments(f.name, u.strip ?? 0);
      if (rel) fileSystem.set(path.join(u.dir, rel), f.data);
    }
  }
  return { manifest, fileSystem };
}

/**
 * RECOMPOSITION prep, the framework half: if the distributive has a build config — bundle it
 * into a module and collect its wasm assets, so the caller (the action) only has to pack this
 * into the response to the runner. The config is NOT executed here.
 *
 * The config's closure is the TOOLING one (`scanToolingCatalog`): devDependencies are allowed,
 * because build tooling is exactly what they contain; the product catalog does not see it.
 * Returns `{ code, wasm: [{ name, bytes }] }`, or null when there is no config.
 */
export async function prepareConfigRecompose({ manifest, fileSystem, engine }) {
  if (!fileSystem.exists(path.join(manifest.root, BUILD_CONFIG_FILE))) return null;
  const resolver = new PackagesResolver({
    fileSystem,
    catalog: {
      ...scanToolingCatalog({ fileSystem, root: manifest.root, frameworkDir: manifest.frameworkDir }),
      framework: manifest.framework ?? {},
    },
  });
  const code = await bundleBuildConfig(fileSystem, resolver, {
    engine, root: manifest.root, frameworkDir: manifest.frameworkDir,
  });
  // the config's wasm is declared as DATA (`buildConfigWasm` in package.json#mosetta): phase 1 does not
  // execute the config and has no other way to learn its needs
  const wasm = [];
  let pkg = null;
  try {
    pkg = fileSystem.readJson(path.join(manifest.root, 'package.json'));
  } catch { /* no package.json — no knob either */ }
  for (const [name, specifier] of Object.entries(pkg?.mosetta?.buildConfigWasm ?? {})) {
    wasm.push({ name, bytes: fileSystem.readFile(resolver.resolve(specifier, manifest.root, null)) });
  }
  return { code, wasm };
}

/**
 * The action's full cycle: container → memory FS → scan → build(). Returns build()'s result.
 *
 * `released` — the ids the target's catalog already holds: released libraries and published
 * packages there are not built again (`build`).
 *
 * `evaluate` — the host's way to run a module the build bundled (a block's settings schema); absent
 * (an isolate), the schemas are skipped with a line in the log, as in any build without it.
 *
 * `buildConfig` — the tenant's hooks, ALREADY made executable through recomposition (the config
 * module was added by the runner into the isolate's bundle, the action imported it and passed it
 * here). If the config EXISTS in the sources but no hooks were passed, a build without them
 * would produce artifacts different from local ones, so the refusal is LOUD: the caller must
 * either go through recomposition or build the traditional way.
 */
export async function buildFromArchive(bytes, options) {
  return buildUnpacked(await unpackArchive(bytes), options);
}

/** The same build over a container already unpacked (`unpackArchive`) — a host that looked inside first does not unpack twice. */
export async function buildUnpacked({ manifest, fileSystem }, { engine, log = () => {}, buildConfig = null, evaluate = undefined, released = null }) {
  if (!buildConfig && fileSystem.exists(path.join(manifest.root, BUILD_CONFIG_FILE))) {
    throw new Error('the tile palette uses mosetta.build.mjs (build hooks), but no executable hooks '
      + 'were passed: go through recomposition or build the traditional way (CLI)');
  }
  const mode = manifest.mode === 'production' ? 'production' : 'development';
  const resolver = new PackagesResolver({
    fileSystem,
    catalog: {
      ...scanCatalog({
        fileSystem,
        root: manifest.root,
        frameworkDir: manifest.frameworkDir,
        includeDev: mode !== 'production',
        log,
      }),
      framework: manifest.framework ?? {},
    },
  });
  return build(manifest.root, {
    mode, log, fileSystem, resolver, engine,
    frameworkDir: manifest.frameworkDir,
    buildConfig: buildConfig ?? INERT_BUILD_CONFIG,
    // a host that may run the code it built (a container, node) describes the blocks' settings
    ...(evaluate ? { evaluate } : {}),
    // what the target already holds is not built again
    ...(released ? { released } : {}),
  });
}
