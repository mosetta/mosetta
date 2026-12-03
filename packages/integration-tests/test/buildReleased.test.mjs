// A build INTO a target that already holds part of it (a platform builds into its own catalog):
// a library released there at its version is not built again, nor a published package released
// there with what it imports; the app itself and the packages of the distribution's own sources
// always are, and the app's modules still name what they import.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf } from '../../build/src/moduleName.mjs';
import { checkPaletteBuild } from '../../build/src/release.mjs';
import { releasedIdsOf } from '../../cli/src/staticBuild.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import {
  STORE_INDEX_KEY,
  readThreeTierCatalogFromMemFs,
  threeTierFiles,
} from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const tileDescriptorsOf = (state, side = 'public') => readThreeTierCatalogFromMemFs(state.fs, side);

describe('a build into a target that already holds part of it', () => {
  let full = null;

  beforeAll(async () => {
    full = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
  }, COLD_BUILD_TIMEOUT);

  it('builds its own, leaves the released library and the released published package', async () => {
    const before = tileDescriptorsOf(full);
    const uiDistribution = before.find((e) => e.reference?.type === 'distribution' && e.reference.namespace === '@mosetta/ui-kit-react');
    const react = before.find((e) => e.reference?.type === 'package' && e.reference.specifier === 'react' && !e.local);
    const ownPackage = before.find((e) => e.reference?.type === 'package' && e.local);
    expect(uiDistribution, 'the fixture is built with the ui kit').toBeTruthy();
    expect(react, 'and with react from the registry').toBeTruthy();
    expect(ownPackage, 'and with a package of its own sources').toBeTruthy();

    const log = [];
    const partial = await build(root, { ...nodeBinding, mode: 'production', log: (line) => log.push(line), released: new Set([uiDistribution.id, react.id, ownPackage.id]) });
    const after = tileDescriptorsOf(partial);
    const ids = new Set(after.map((e) => e.id));

    expect(after.some((e) => e.reference?.namespace === '@mosetta/ui-kit-react'), 'nothing of the released library').toBe(false);
    expect(partial.fs.get(`public/${artifactKeyOf(react.id)}`), 'the released package is not built').toBeUndefined();
    expect(ids.has(react.id)).toBe(false);
    expect(ids.has(ownPackage.id), 'a package of its own sources is built all the same').toBe(true);

    const own = before.filter((e) => e.reference?.namespace === '@fixture/renderapp' && e.reference.type !== 'distribution');
    expect(own.length).toBeGreaterThan(0);
    for (const entry of own) {
      const built = after.find((e) => e.id === entry.id);
      expect(built, `${entry.id} is built`).toBeTruthy();
      expect(built.integrity, `${entry.id}: the same bytes`).toBe(entry.integrity);
      expect(built.dependencies, `${entry.id}: the same edges, the released ones included`).toEqual(entry.dependencies);
    }
    expect(after.length).toBeLessThan(before.length);
    expect(log.some((line) => /\(1 released — not built\)/.test(line)), 'the library said').toBe(true);
    expect(log.some((line) => /released — not built\)/.test(line) && /package tile/.test(line)), 'the packages said').toBe(true);
  }, COLD_BUILD_TIMEOUT);

  it('built over a platform\'s descriptor (mosetta build --released), it is a tile palette of its brand', async () => {
    const before = tileDescriptorsOf(full);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-released-'));
    try {
      // what the platform holds: every tile of another brand, every published package
      const platformEntities = before.filter((e) => e.reference?.namespace !== '@fixture/renderapp' && !e.local);
      for (const [rel, body] of threeTierFiles(platformEntities)) {
        const dest = path.join(dir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, body);
      }
      const file = path.join(dir, STORE_INDEX_KEY);
      const palette = await build(root, { ...nodeBinding, mode: 'production', log: () => {}, released: await releasedIdsOf(file) });
      const catalogs = { public: tileDescriptorsOf(palette, 'public'), private: tileDescriptorsOf(palette, 'private') };
      expect(() => checkPaletteBuild(catalogs, '@fixture/renderapp')).not.toThrow();
      expect(() => checkPaletteBuild({ public: before, private: [] }, '@fixture/renderapp'), 'the whole build is not one').toThrow(/is not of the brand @fixture\/renderapp/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, COLD_BUILD_TIMEOUT);
});
