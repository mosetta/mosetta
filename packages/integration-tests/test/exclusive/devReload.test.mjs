// Dev-loop rebuild policy: content json is written by the EDITOR itself — a reload would kill
// its session. So a content edit = SILENT rebuild, a code edit = rebuild + reload signal.
// The test drives the LOOP (`startDevBuilder`) without any HTTP: serving and SSE are the
// worker's job, covered by `devSinglePort`. Here — watch, rebuild, and resolution
// freshness.
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDevBuilder } from '../../../cli/src/devBuilder.mjs';
import { artifactKeyOf } from '../../../build/src/moduleName.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';
import { readThreeTierCatalogFromMemFs } from '../helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'renderapp');

const pageFile = path.join(root, 'pages', 'home', 'versions', '1.json');
const cssFile = path.join(root, 'tiles', 'hello', 'hello.styles.css');
const distroFile = path.join(root, 'package.json');
const newModDir = path.join(root, 'tiles', 'tempnew');
const locallibDir = path.join(root, 'locallib');
const fixtureLock = path.join(root, 'pnpm-lock.yaml');
const NEW_FULL = '@fixture/renderapp@0.0.1/tempnew/component';

async function waitFor(what, cond, timeoutMs = 8000) {
  const startedAt = Date.now();
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`TIMEOUT: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('dev reload policy', () => {
  let pageOriginal = null;
  let cssOriginal = null;
  let distroOriginal = null;
  let builder = null;
  // "a rebuild happened" and "it was a CODE edit" are facts of the loop itself, not HTTP
  let rebuilds = 0;
  let codeChanges = 0;
  let r0 = 0;

  function depKeys() { // three-tier catalog carries the ids
    return readThreeTierCatalogFromMemFs(builder.getState().fs, 'public').map((e) => e.id);
  }

  beforeAll(async () => {
    pageOriginal = fs.readFileSync(pageFile, 'utf8');
    cssOriginal = fs.readFileSync(cssFile, 'utf8');
    distroOriginal = fs.readFileSync(distroFile, 'utf8');
    fs.rmSync(newModDir, { recursive: true, force: true }); // leftovers of an aborted previous run

    // a workspace-LIKE package for scenario 5. The resolver rides the CATALOG from the lock:
    // a package on disk without a lock entry is a phantom, and that is policy. So
    // the "install" is simulated honestly — by writing a `link:` edge into the NEAREST fixture
    // lock (the scanner collects all locks up the chain, a nested project is legitimate); a
    // node_modules symlink is no longer needed at all.
    fs.rmSync(locallibDir, { recursive: true, force: true });
    fs.rmSync(fixtureLock, { force: true });
    fs.mkdirSync(locallibDir, { recursive: true });
    fs.writeFileSync(path.join(locallibDir, 'package.json'),
      JSON.stringify({ name: 'locallib', version: '1.0.0', type: 'module', exports: { './a': './a.js' } }));
    fs.writeFileSync(path.join(locallibDir, 'a.js'), 'export const A = \'from-a\';\n');
    fs.writeFileSync(path.join(locallibDir, 'b.js'), 'export const B = \'from-b\';\n');
    fs.writeFileSync(fixtureLock,
      'lockfileVersion: \'9.0\'\n'
      + 'importers:\n'
      + '  .:\n'
      + '    dependencies:\n'
      + '      locallib:\n'
      + '        specifier: link:locallib\n'
      + '        version: link:locallib\n');

    builder = await startDevBuilder({
      ...nodeBinding,
      root,
      onRebuild: (_state, { codeChange }) => {
        rebuilds += 1;
        if (codeChange) codeChanges += 1;
      },
    });
    r0 = rebuilds;
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    if (pageOriginal !== null) fs.writeFileSync(pageFile, pageOriginal);
    if (cssOriginal !== null) fs.writeFileSync(cssFile, cssOriginal);
    if (distroOriginal !== null) fs.writeFileSync(distroFile, distroOriginal);
    fs.rmSync(newModDir, { recursive: true, force: true });
    fs.rmSync(fixtureLock, { force: true });
    fs.rmSync(locallibDir, { recursive: true, force: true });
    builder?.close();
  });

  it('content json change → silent rebuild (no SSE reload)', async () => {
    // the write is REPEATED while waiting: the first edit can land in the gap before the watcher
    // is attached, and then nothing would ever come — a flake that only showed up when this suite
    // ran right after a heavy one. Extra writes only mean extra rebuilds, which is what is asserted.
    const touch = () => fs.writeFileSync(pageFile, pageOriginal.trimEnd() + '\n');
    touch();
    await waitFor('silent rebuild after content change', () => {
      if (rebuilds > r0) return true;
      touch();
      return false;
    });
    await new Promise((r) => setTimeout(r, 500)); // grace: a wrong reload would land here
    expect(codeChanges, 'content edit is NOT marked as a code edit — no browser reload').toBe(0);
  });

  it('code change → rebuild marked as a code edit (reload signal)', async () => {
    fs.writeFileSync(cssFile, cssOriginal + '\n/* touched by devReload test */\n');
    await waitFor('rebuild after code edit', () => codeChanges > 0);
    expect(rebuilds, 'code change also rebuilt').toBeGreaterThan(r0);
  });

  // checkout resilience: a brand-NEW module (entrypoint) appears mid-session → the rebuild
  // rescans discovery from disk and starts serving its artifact, no dev-server restart
  it('new module folder mid-session → rescan + artifact built (no restart)', async () => {
    fs.mkdirSync(newModDir, { recursive: true });
    fs.writeFileSync(path.join(newModDir, 'tempnew.component.tsx'),
      'import { defineComponentSide } from \'@mosetta/react\';\n'
      + 'export default defineComponentSide({ Component: () => <b>tempnew</b> });\n');
    await waitFor('new module artifact appeared in the build',
      () => builder.getState().fs.get(`public/${artifactKeyOf(NEW_FULL)}`) !== undefined);
  });

  it('package.json change → rebuild (composition inputs are watched)', async () => {
    const r2 = rebuilds;
    fs.writeFileSync(distroFile, distroOriginal.trimEnd() + '\n');
    // Composition changes invalidate the entire artifact cache. Unlike a one-file edit, this
    // repeats the cold build from beforeAll and needs its build-sized deadline on cloud CPUs.
    await waitFor('rebuild after package.json touch', () => rebuilds > r2, 60_000);
  }, 90_000);

  // resolution freshness: a module imports a subpath of an "installed" (= lock-recorded)
  // package → a dependency artifact appears; then the package EXPORTS map grows mid-session,
  // and the module imports the new subpath. The catalog is rescanned on every iteration, and
  // package.json is read by the resolver through the port without caching — freshness by
  // construction, no Module._readPackage patching (freshPackageReader is no longer involved)
  it('workspace exports-map edit mid-session → fresh resolve, no restart', async () => {
    fs.writeFileSync(path.join(newModDir, 'tempnew.component.tsx'),
      'import { defineComponentSide } from \'@mosetta/react\';\n'
      + 'import { A } from \'locallib/a\';\n'
      + 'export default defineComponentSide({ Component: () => <b>{A}</b> });\n');
    await waitFor('locallib/a dependency artifact', () => depKeys().some((k) => k === 'deps/locallib@1.0.0/a'), 60_000);
    fs.writeFileSync(path.join(locallibDir, 'package.json'),
      JSON.stringify({ name: 'locallib', version: '1.0.0', type: 'module', exports: { './a': './a.js', './b': './b.js' } }));
    fs.writeFileSync(path.join(newModDir, 'tempnew.component.tsx'),
      'import { defineComponentSide } from \'@mosetta/react\';\n'
      + 'import { B } from \'locallib/b\';\n'
      + 'export default defineComponentSide({ Component: () => <b>{B}</b> });\n');
    await waitFor('locallib/b resolved after mid-session exports-map edit', () => depKeys().some((k) => k === 'deps/locallib@1.0.0/b'), 60_000);
  }, 150_000);
});
