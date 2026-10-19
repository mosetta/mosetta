// A build INTO a target that already holds part of it (a platform builds into its own catalog):
// a library released there at its version is not built again, nor a published package released
// there with what it imports; the app itself and the packages of the distribution's own sources
// always are, and the app's modules still name what they import.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const tileDescriptorsOf = (state) => JSON.parse(state.fs.get('public/modules.json'));

describe('a build into a target that already holds part of it', () => {
  let full = null;

  beforeAll(async () => {
    full = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
  }, 120_000);

  it('builds its own, leaves the released library and the released published package', async () => {
    const before = tileDescriptorsOf(full);
    const uiDistribution = before.find((e) => e.reference?.type === 'distribution' && e.reference.namespace === 'mosetta-ui');
    const react = before.find((e) => e.reference?.type === 'package' && e.reference.specifier === 'react' && !e.local);
    const ownPackage = before.find((e) => e.reference?.type === 'package' && e.local);
    expect(uiDistribution, 'the fixture is built with the ui kit').toBeTruthy();
    expect(react, 'and with react from the registry').toBeTruthy();
    expect(ownPackage, 'and with a package of its own sources').toBeTruthy();

    const log = [];
    const partial = await build(root, { ...nodeBinding, mode: 'production', log: (line) => log.push(line), released: new Set([uiDistribution.id, react.id, ownPackage.id]) });
    const after = tileDescriptorsOf(partial);
    const ids = new Set(after.map((e) => e.id));

    expect(after.some((e) => e.reference?.namespace === 'mosetta-ui'), 'nothing of the released library').toBe(false);
    expect(partial.fs.get(`public/modules/${react.id}/${react.id}.js`), 'the released package is not built').toBeUndefined();
    expect(ids.has(react.id)).toBe(false);
    expect(ids.has(ownPackage.id), 'a package of its own sources is built all the same').toBe(true);

    const own = before.filter((e) => e.reference?.namespace === 'renderfx' && e.reference.type !== 'distribution');
    expect(own.length).toBeGreaterThan(0);
    for (const entry of own) {
      const built = after.find((e) => e.id === entry.id);
      expect(built, `${entry.id} is built`).toBeTruthy();
      expect(built.integrity, `${entry.id}: the same bytes`).toBe(entry.integrity);
      expect(built.dependencies, `${entry.id}: the same edges, the released ones included`).toEqual(entry.dependencies);
    }
    expect(after.length).toBeLessThan(before.length);
    expect(log.some((line) => /\(1 released — not built\)/.test(line)), 'the library said').toBe(true);
    expect(log.some((line) => /released — not built\)/.test(line) && /dependency artifact/.test(line)), 'the packages said').toBe(true);
  }, 120_000);
});
