// The portable half of the build action: its body is ONE BINARY tar
// (scan.json + gzip-tar of sources + gzip-tars of packages + meta), unpacked into a memory FS
// INSIDE, lock+code scan INSIDE, and the build is the same build(). Single criterion: artifacts
// are BYTE-EQUAL to a direct local build of the same distributive.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { scanCatalog, scanToolingCatalog } from '../../build/src/scanner.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { buildFromArchive, gunzip, parseTar, unpackArchive } from '../../build/src/archive.mjs';
import { packBuildArchive } from '../../cli/src/buildArchivePacker.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');
const { frameworkDir, engine } = nodeBinding;

describe('build archive ("sources + tarballs + scan = build")', () => {
  let archive = null;
  let viaArchive = null;
  let direct = null;

  it('packs the container: trusted side assembles sources + lock + closure packages', async () => {
    archive = await packBuildArchive({ root, frameworkDir, mode: 'development' });
    expect(archive.length > 100_000, `container assembled (${archive.length} bytes)`).toBe(true);
    const { manifest, fileSystem: unpacked } = await unpackArchive(archive);
    expect(manifest.root.startsWith('/repo/'), 'the world is virtual: /repo mirrors the lock layout').toBe(true);
    expect(unpacked.exists(path.join(manifest.root, 'package.json')), 'sources unpacked').toBe(true);
    expect(unpacked.exists('/repo/pnpm-lock.yaml'), 'the lock arrived — the inside scan is possible').toBe(true);
  });

  it('build from the container is byte-equal to the direct build', async () => {
    // build FROM THE CONTAINER (memory FS, scan inside) against a direct build from disk
    viaArchive = await buildFromArchive(archive, { engine });
    direct = await build(root, { ...nodeBinding, log: () => {} });

    const a = viaArchive.fs.files;
    const b = direct.fs.files;
    const missing = [...b.keys()].filter((k) => !a.has(k));
    const extra = [...a.keys()].filter((k) => !b.has(k));
    expect(missing, 'nothing lost from the archive build').toEqual([]);
    expect(extra, 'nothing extra in the archive build').toEqual([]);
    let diffs = 0;
    for (const [rel, content] of b) {
      if (Buffer.compare(Buffer.from(a.get(rel)), Buffer.from(content)) !== 0) {
        diffs++;
        if (diffs <= 3) console.log(`  diverged: ${rel}`);
      }
    }
    expect(diffs, `byte-level divergence in ${diffs} files`).toBe(0);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('pages and prefabs also came from the memory world', () => {
    expect(viaArchive.pages.length, 'pages match').toBe(direct.pages.length);
    expect(viaArchive.prefabs.length, 'prefabs match').toBe(direct.prefabs.length);
  });

  it('mosetta.build.mjs in sources → loud refusal with a recipe, not a silent hook-less build', async () => {
    // a distributive WITH mosetta.build.mjs (build hooks) — the isolate refuses LOUDLY instead of
    // silently building the wrong artifacts without hooks (no foreign code runs here)
    const hooked = await packBuildArchive({ root: path.join(here, 'fixtures', 'buildconfig'), frameworkDir, mode: 'development' });
    await assert.rejects(() => buildFromArchive(hooked, { engine }),
      (e) => e.message.includes('mosetta.build.mjs') && e.message.includes('traditional way'),
      'the refusal must name the cause and the way out');
  });

  it('two closures: tooling lives in devDependencies and never leaks into the product one', () => {
    // TWO CLOSURES: build-config dependencies are tools, their home is
    // devDependencies. Checked in PROD mode, where the product policy is strict.
    const hookedRoot = path.join(here, 'fixtures', 'hookedapp');
    const { fileSystem } = nodeBinding;
    const product = new PackagesResolver({
      fileSystem,
      catalog: scanCatalog({ fileSystem, root: hookedRoot, frameworkDir, includeDev: false }),
    });
    const tooling = new PackagesResolver({
      fileSystem,
      catalog: scanToolingCatalog({ fileSystem, root: hookedRoot, frameworkDir }),
    });
    // the tool sits in devDependencies (its lawful home) — the tooling closure sees it
    expect(tooling.resolve('lightningcss-wasm', hookedRoot, ['import']).includes('lightningcss-wasm'),
      'tooling closure resolves a devDependency of the build config').toBe(true);
    // ...while the product one REFUSES: config imports are not its seeds, no leak. In prod the
    // refusal comes through the devDeps policy (for a PRODUCT importer the advice "move to
    // dependencies" is right); in dev it is simply "no edge": the target is not in the closure
    // because no product code asked for it.
    assert.throws(() => product.resolve('lightningcss-wasm', hookedRoot, ['import']),
      (e) => e.code === 'DEV_DEPENDENCY',
      'prod: the tool is unavailable to product code');
    const productDev = new PackagesResolver({
      fileSystem,
      catalog: scanCatalog({ fileSystem, root: hookedRoot, frameworkDir, includeDev: true }),
    });
    assert.throws(() => productDev.resolve('lightningcss-wasm', hookedRoot, ['import']),
      (e) => e.code === 'MODULE_NOT_FOUND',
      'dev: the tool does NOT leak into the product catalog — it is not in the closure');
    // and the product policy gives no harmful advice "move the tool into dependencies"
    const warnings = [];
    scanCatalog({ fileSystem, root: hookedRoot, frameworkDir, includeDev: true, log: (m) => warnings.push(m) });
    expect(warnings.some((w) => w.includes('lightningcss-wasm')),
      `a CONFIG dependency must not be warned about, got: ${JSON.stringify(warnings)}`).toBe(false);
  });

  it('reproducibility: sources.tgz and packages/*.tgz are byte-equal across file order and mtime', async () => {
    const tmpFixture = fs.mkdtempSync(path.join(here, '.tmp-repro-'));
    const copyWithMtime = (src, dst, mtimeSec) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, e.name);
        const d = path.join(dst, e.name);
        if (e.isDirectory()) copyWithMtime(s, d, mtimeSec);
        else if (e.isFile()) {
          fs.copyFileSync(s, d);
          fs.utimesSync(d, mtimeSec, mtimeSec);
        }
      }
    };

    try {
      copyWithMtime(root, tmpFixture, 1_600_000_000);
      const first = await packBuildArchive({ root: tmpFixture, frameworkDir, mode: 'production' });

      copyWithMtime(root, tmpFixture, 1_798_000_000);
      const origReaddir = fs.readdirSync;
      fs.readdirSync = function (...args) {
        const res = origReaddir.apply(this, args);
        return Array.isArray(res) ? res.slice().reverse() : res;
      };
      let second;
      try {
        second = await packBuildArchive({ root: tmpFixture, frameworkDir, mode: 'production' });
      } finally {
        fs.readdirSync = origReaddir;
      }

      const byName = (tar) => new Map(parseTar(tar).map((e) => [e.name, e.data]));
      const m1 = byName(first);
      const m2 = byName(second);

      expect(Buffer.compare(Buffer.from(first), Buffer.from(second)), 'outer container byte-equal').toBe(0);
      expect(Buffer.compare(Buffer.from(m1.get('sources.tgz')), Buffer.from(m2.get('sources.tgz'))),
        'sources.tgz byte-equal').toBe(0);

      const pkgNames = [...m1.keys()].filter((k) => k.startsWith('packages/'));
      expect(pkgNames.length > 0, 'closure packages present').toBe(true);
      for (const name of pkgNames) {
        expect(Buffer.compare(Buffer.from(m1.get(name)), Buffer.from(m2.get(name))),
          `${name} byte-equal`).toBe(0);
      }

      const isSorted = (arr) => arr.every((v, i) => i === 0 || arr[i - 1] <= v);
      const sourceEntries = parseTar(await gunzip(m1.get('sources.tgz'))).map((e) => e.name);
      expect(isSorted(sourceEntries), 'sources.tgz entries sorted canonically').toBe(true);
      const pkg0Entries = parseTar(await gunzip(m1.get(pkgNames[0]))).map((e) => e.name);
      expect(isSorted(pkg0Entries), `${pkgNames[0]} entries sorted canonically`).toBe(true);
    } finally {
      fs.rmSync(tmpFixture, { recursive: true, force: true });
    }
  });
});
