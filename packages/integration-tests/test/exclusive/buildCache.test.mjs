// Artifact cache between build iterations (dev server): editing a single file must rebuild
// only the artifacts whose graphs include it. Pins:
//  1) the cache does NOT change the result: a cached build is byte-identical to an uncached one;
//  2) nothing changed → zero rebuilds;
//  3) editing an app source → exactly one artifact;
//  4) MONOREPO (our case and the consumer's): workspace library sources live outside the app
//     root and enter the graph DEREFERENCED (realPath), so editing them honestly invalidates
//     dependent artifacts — both module artifacts and framework dependency artifacts;
//  5) the "epoch" (mode, package catalog) resets the cache entirely: `pnpm add` changes
//     resolution without touching a single source file;
//  6) a graph file that disappeared is also an invalidation (otherwise dev would keep serving
//     a dead artifact).
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../../build/src/build.mjs';
import { ArtifactCache } from '../../../build/src/artifactCache.mjs';
import { PackagesResolver } from '../../../build/src/packagesResolver.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'renderapp');
const repo = path.resolve(here, '..', '..', '..', '..');
const cache = new ArtifactCache(nodeBinding.fileSystem);
const opts = { ...nodeBinding, mode: 'development', log: () => {} };

// touch ONLY the mtime: repository file contents stay intact, invalidation looks at mtime
function touch(f) {
  const now = new Date();
  fs.utimesSync(f, now, now);
}

function diffs(a, b) {
  let n = 0;
  for (const [rel, bytes] of a.fs.files) {
    if (Buffer.compare(Buffer.from(b.fs.get(rel) ?? ''), Buffer.from(bytes)) !== 0) n++;
  }
  return n;
}

describe('artifact cache between build iterations', () => {
  let baseline = null;
  let cold = null;
  let warm = null;

  beforeAll(async () => {
    baseline = await build(root, { ...nodeBinding, mode: 'development', log: () => {} });
    await build(root, { ...opts, cache });
    cold = cache.take();
  }, 2 * COLD_BUILD_TIMEOUT);

  it('first build compiles everything', () => {
    expect(cold.misses, `first build compiles everything (built ${cold.misses})`).toBeGreaterThan(20);
  });

  it('unchanged rebuild reuses all artifacts, byte-identical', async () => {
    warm = await build(root, { ...opts, cache });
    const warmStats = cache.take();
    expect(warmStats.misses, `nothing changed → nothing to rebuild (rebuilt ${warmStats.misses})`).toBe(0);
    expect(warmStats.hits, 'all artifacts reused').toBe(cold.misses);
    expect(diffs(baseline, warm), 'cached artifacts are byte-identical to an uncached build').toBe(0);
  }, COLD_BUILD_TIMEOUT);

  it('editing an app module rebuilds exactly one artifact', async () => {
    touch(path.join(root, 'tiles', 'hello', 'hello.component.tsx'));
    const afterApp = await build(root, { ...opts, cache });
    const appStats = cache.take();
    expect(appStats.misses, `editing a module rebuilds exactly it (rebuilt ${appStats.misses})`).toBe(1);
    expect(diffs(baseline, afterApp), 'bytes did not diverge').toBe(0);
  }, COLD_BUILD_TIMEOUT);

  it('monorepo: workspace library and framework source edits invalidate dependents', async () => {
    const outside = [...warm.watchFiles].filter((f) => !f.startsWith(root));
    const libSource = outside.find((f) => f.includes(`${path.sep}ui-kit-react${path.sep}`) && f.endsWith('.tsx'));
    expect(libSource, 'workspace library sources enter the watch graph').toBeTruthy();
    assert.ok(libSource.startsWith(repo) && !libSource.includes('node_modules'),
      `path dereferenced to the real file, not a node_modules symlink: ${libSource}`);
    touch(libSource);
    const afterLib = await build(root, { ...opts, cache });
    const libStats = cache.take();
    expect(libStats.misses, `editing the library rebuilds its artifact (rebuilt ${libStats.misses})`).toBe(1);
    expect(diffs(baseline, afterLib), 'bytes did not diverge').toBe(0);

    // framework source that ends up in a DEPENDENCY ARTIFACT (bare import, not bundled into the module)
    const fwSource = outside.find((f) => f.includes(`${path.sep}packages${path.sep}runtime${path.sep}src${path.sep}`));
    expect(fwSource, 'framework sources are in the graph too (previously nobody saw them — watchFiles was empty)').toBeTruthy();
    touch(fwSource);
    const afterFw = await build(root, { ...opts, cache });
    const fwStats = cache.take();
    expect(fwStats.misses, `editing a framework source invalidates dependent artifacts (rebuilt ${fwStats.misses})`).toBeGreaterThanOrEqual(1);
    expect(diffs(baseline, afterFw), 'bytes did not diverge').toBe(0);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('epoch: mode change and package catalog change reset the cache entirely', async () => {
    await build(root, { ...opts, cache, mode: 'production' });
    const prodStats = cache.take();
    expect(prodStats.hits, 'mode change resets the cache entirely (artifacts differ)').toBe(0);
    await build(root, { ...opts, cache, mode: 'production' });
    expect(cache.take().misses, 'in the same mode the cache works again').toBe(0);

    const changedCatalog = new PackagesResolver({
      fileSystem: nodeBinding.fileSystem,
      catalog: {
        ...nodeBinding.resolver.catalog,
        edges: { ...nodeBinding.resolver.catalog.edges, '/simulated/installed/pkg': { extra: '/simulated/extra' } },
      },
    });
    await build(root, { ...opts, cache, mode: 'production', resolver: changedCatalog });
    expect(cache.take().hits, 'a changed package catalog resets the cache (different resolution, same sources)').toBe(0);
  }, 3 * COLD_BUILD_TIMEOUT);

  it('missing graph file invalidates the artifact', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-cache-'));
    try {
      const victim = path.join(tmp, 'source.ts');
      fs.writeFileSync(victim, 'export const x = 1;\n');
      const tiny = new ArtifactCache(nodeBinding.fileSystem);
      let produced = 0;
      const make = () => tiny.memo('probe', () => { produced++; return { watchFiles: [victim] }; });
      await make();
      await make();
      expect(produced, 'unchanged file — the artifact comes from the cache').toBe(1);
      fs.rmSync(victim);
      await make();
      expect(produced, 'a graph file disappeared → the artifact is rebuilt, not served dead').toBe(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
