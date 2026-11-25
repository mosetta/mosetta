// END OF THE CHAIN: the build action — the server facet of the platform — builds a
// FOREIGN distribution inside a workerd isolate. The full path with no side doors:
//   the platform build bundles the action (JS engines into a monolith, wasm as private assets)
//   → the runner verifies SRI against the catalog and mounts wasm as declared modules
//   → POST of a binary tar container ("sources + lockfile + tarballs") via /api/server-action/…
//   → isolate: unpack into a memory FS → scan lock+code → build() on wasm engines
//   → response: a sha256 manifest — and it MUST MATCH a direct local build.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { freePort } from './harness/freePort.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { startNodeRunnerServer } from './harness/nodeRunner.mjs';
import { DEFAULT_INTERSECTION_LIMITS } from '../../dev-runtime/src/dev-runtime.ts';
import { packBuildArchive } from '../../cli/src/buildArchivePacker.mjs';
import { build } from '../../build/src/build.mjs';
import { loadBuildConfig } from '../../cli/src/buildConfigLoader.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const platformRoot = path.join(here, 'fixtures', 'buildaction');
const tenantRoot = path.join(here, 'fixtures', 'renderapp');
const FULL = '_ns_platform_t_server_n_builder_v_0_0_1';

describe('build action e2e', () => {
  let port = 0;
  let provider = null;
  let runner = null;

  let expected = null;
  let expectedHashes = null;
  let out = null;

  function postBuild(body) {
    // Do not pool the outer test connection across CPU-heavy archive/local builds.
    // Worker Loader keeps the composed isolate warm independently of this HTTP connection.
    return fetch(`http://127.0.0.1:${port}/api/server-action/${FULL}/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', connection: 'close' },
      body,
    });
  }

  beforeAll(async () => {
    // the PLATFORM distribution: the builder action gets bundled, wasm engines ship as assets
    provider = await startStaticProvider({ ...nodeBinding, root: platformRoot, port: await freePort() });
    // pure Node runner: composes the action from the catalog and runs esbuild/rollup/lightningcss wasm in a worker thread
    runner = await startNodeRunnerServer({
      providerOrigin: `${provider.origin}/`,
      limits: {
        enforceSsrf: false,
        enforceProcessEnv: false,
        maxMemoryMb: 512,
        maxCpuMs: 120_000,
        maxWallMs: 120_000,
        maxSubrequests: 500,
        // The platform builder bundles `@mosetta/build` (`node:module` for `builtinModules`)
        // and PostCSS/CJS compat shims (`node:fs` static re-export), which workerd provides under `nodejs_compat`.
        allowedNodeBuiltins: [
          ...DEFAULT_INTERSECTION_LIMITS.allowedNodeBuiltins,
          'node:fs',
          'node:module',
        ],
      },
    });
    port = runner.port;
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await runner?.close();
    provider?.watcher.close();
    provider?.server.close();
  });

  it('bundles the platform: monolith + wasm engines as descriptor assets', () => {
    const state = provider.getState();
    const descriptor = JSON.parse(state.fs.get(`private/modules/${FULL}/${FULL}.json`));
    expect(descriptor.assets.includes('esbuild.wasm'), 'esbuild.wasm is a descriptor asset').toBe(true);
    expect(descriptor.assets.includes('bindings_wasm_bg.wasm'), 'rollup wasm is a descriptor asset').toBe(true);
    expect(state.fs.get(`private/modules/${FULL}/esbuild.wasm`).length > 5_000_000, 'engine bytes are in place').toBe(true);
    const monolith = state.fs.get(`private/modules/${FULL}/${FULL}.js`);
    expect(monolith.includes('__ROLLUP_WASM__'), 'rollup URL patch applied by the mosetta.build.mjs hook').toBe(true);
    expect(monolith.includes('bindings_wasm_bg.wasm",import.meta.url'), 'default wasm URL fetch cut out').toBe(false);
  });

  it('builds the tenant container inside the isolate', async () => {
    // body: the tenant container (renderapp) + a local reference of the same build
    const archive = await packBuildArchive({ root: tenantRoot, frameworkDir: nodeBinding.frameworkDir, mode: 'development' });
    expected = await build(tenantRoot, { ...nodeBinding, log: () => {} });
    expectedHashes = new Map(
      [...expected.fs.files].map(([rel, c]) => [rel, crypto.createHash('sha256').update(c).digest('hex')]),
    );
    const res = await postBuild(archive);
    const raw = await res.text();
    expect(res.status, `action answered 200, not ${res.status}: ${raw.slice(0, 300)}`).toBe(200);
    out = JSON.parse(raw);
    expect(out.ok, `build inside the isolate succeeded: ${out.error ?? ''}`).toBe(true);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('matches every artifact sha256 against the local build', () => {
    // byte-level verdict: sha256 of every artifact equals the local build
    expect(out.count, 'artifact set matches by count').toBe(expected.fs.files.size);
    let diffs = 0;
    for (const [rel, hash] of expectedHashes) {
      if (out.files[rel] !== hash) {
        diffs++;
        if (diffs <= 3) console.log(`  ✗ diverged: ${rel}`);
      }
    }
    expect(diffs, `sha256 diverged in ${diffs} files`).toBe(0);
  });

  it('executes tenant hooks via recomposition', async () => {
    // hookedapp has a portable mosetta.build.mjs; locally node runs it (loadBuildConfig), in the
    // isolate it's phase 2 after recompose. sha256 must converge: same hook code, two runtimes.
    const hookedRoot = path.join(here, 'fixtures', 'hookedapp');
    const hookedArchive = await packBuildArchive({ root: hookedRoot, frameworkDir: nodeBinding.frameworkDir, mode: 'development' });
    const hookedLocal = await build(hookedRoot, {
      ...nodeBinding,
      buildConfig: await loadBuildConfig(hookedRoot),
      log: () => {},
    });
    const res2 = await postBuild(hookedArchive);
    const raw2 = await res2.text();
    expect(res2.status, `hooked tenant: ${res2.status}: ${raw2.slice(0, 300)}`).toBe(200);
    const out2 = JSON.parse(raw2);
    expect(out2.ok, `build with hooks succeeded: ${out2.error ?? ''}`).toBe(true);
    expect(out2.hooked, 'phase 2 really executed the config from the archive').toBe(true);
    expect(out2.count, 'artifact set matches').toBe(hookedLocal.fs.files.size);
    let hookedDiffs = 0;
    for (const [rel, c] of hookedLocal.fs.files) {
      const h = crypto.createHash('sha256').update(c).digest('hex');
      if (out2.files[rel] !== h) hookedDiffs++;
    }
    expect(hookedDiffs, `hooked tenant sha256 diverged in ${hookedDiffs} files`).toBe(0);
    const stamped = [...hookedLocal.fs.files].find(([rel, c]) => rel.endsWith('.js') && String(c).includes('hooked:'));
    expect(stamped, 'the hook observably fired (marker in an artifact) — the comparison is not degenerate').toBeTruthy();
    expect(
      String(stamped[1]).includes('.a{color:red;margin:0}'),
      'the marker carries the RESULT of the wasm css compiler (Lightning CSS minified the inline)',
    ).toBe(true);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('SELF-BUILD: the builder builds its own distribution', async () => {
    // The action builds the very distribution whose monolith is currently executing. The most
    // honest portability test: the builder closure includes both wasm engines and @mosetta/build,
    // and the result must match a local build of the same fixture.
    const selfArchive = await packBuildArchive({ root: platformRoot, frameworkDir: nodeBinding.frameworkDir, mode: 'development' });
    const selfLocal = await build(platformRoot, { ...nodeBinding, log: () => {} });
    const res3 = await postBuild(selfArchive);
    const raw3 = await res3.text();
    expect(res3.status, `self-build: ${res3.status}: ${raw3.slice(0, 300)}`).toBe(200);
    const out3 = JSON.parse(raw3);
    expect(out3.ok, `self-build succeeded: ${out3.error ?? ''}`).toBe(true);
    expect(out3.count, 'self-build artifact set matches').toBe(selfLocal.fs.files.size);
    let selfDiffs = 0;
    for (const [rel, c] of selfLocal.fs.files) {
      if (out3.files[rel] !== crypto.createHash('sha256').update(c).digest('hex')) {
        selfDiffs++;
        if (selfDiffs <= 3) console.log(`  ✗ diverged: ${rel}`);
      }
    }
    expect(selfDiffs, `self-build diverged in ${selfDiffs} files`).toBe(0);
    // the self-build artifacts contain both the builder monolith and its wasm engines
    expect(out3.files[`private/modules/${FULL}/${FULL}.js`], 'builder monolith built').toBeTruthy();
    expect(out3.files[`private/modules/${FULL}/esbuild.wasm`], 'wasm engine re-emitted as an asset').toBeTruthy();
  }, 2 * COLD_BUILD_TIMEOUT);
});
