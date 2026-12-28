// Private catalog: private entities (server/ssr) carry descriptors of
// the same shape as public ones: id + reference + assets + dependencies + integrity;
// a per-entity json next to the monolith and the private/modules.json aggregate. The runner learns
// the isolate composition from it and verifies delivery integrity. There is no router:
// no router entity, no well-known alias.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf, entityDirOf } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { STORE_INDEX_KEY, readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const sri = (bytes) => `sha256-${crypto.createHash('sha256').update(bytes).digest('base64')}`;

describe('private catalog', () => {
  let state = null;
  let catalog = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
    catalog = readThreeTierCatalogFromMemFs(state.fs, 'private');
  }, COLD_BUILD_TIMEOUT);

  it('emits private descriptors with matching integrity and existing assets', () => {
    expect(Boolean(state.fs.get(`private/${STORE_INDEX_KEY}`)), 'private/index.json exists').toBe(true);
    expect(Array.isArray(catalog) && catalog.length > 0, 'private three-tier catalog exists and is non-empty').toBe(true);

    const types = new Set(catalog.map((d) => d.reference.type));
    expect(types.has('router'), 'no router in the catalog any more').toBe(false);
    expect(types.has('ssr'), 'ssr facet in the catalog').toBe(true);
    expect(types.has('server'), 'server monolith in the catalog (renderapp carries a server module)').toBe(true);

    for (const d of catalog) {
      const base = `private/${entityDirOf(d.id)}`;
      const js = state.fs.get(`private/${artifactKeyOf(d.id)}`);
      expect(js, `monolith ${d.id} sits next to its descriptor`).toBeTruthy();
      expect(d.integrity, `integrity of ${d.id} is the SRI of the served monolith bytes`).toBe(sri(js));
      expect(d.dependencies, 'monolith is self-contained — no edges').toEqual([]);
      const perEntity = JSON.parse(state.fs.get(`private/${artifactKeyOf(d.id, 'json')}`));
      expect(perEntity, 'per-entity descriptor equals the aggregate record').toEqual(d);
      for (const a of d.assets) {
        expect(state.fs.get(`${base}/${a}`), `declared asset ${a} exists (${d.id})`).toBeTruthy();
      }
    }
  });

  it('keeps private maps addressable by artifact path without stamping tile names into the JS', () => {
    const defaults = [];
    for (const d of catalog) {
      const key = artifactKeyOf(d.id);
      const js = state.fs.get(`private/${key}`);
      expect(js.includes('//# sourceMappingURL='), d.id).toBe(false);
      expect(d.assets, d.id).toContain(path.posix.basename(key) + '.map');
      const map = JSON.parse(state.fs.get(`private/${key}.map`));
      expect(map.version).toBe(3);
      expect(map.mappings.length).toBeGreaterThan(0);
      if (d.reference.type === 'ssr' && ['main', 'hello'].includes(d.reference.name)) defaults.push(d);
    }
    expect(defaults).toHaveLength(2);
    expect(defaults[0].id).not.toBe(defaults[1].id);
    expect(defaults[0].integrity).toBe(defaults[1].integrity);
  });

  it('ships no router: neither a well-known alias nor a descriptor pointing at one', () => {
    expect(state.fs.get('private/defaultRouter.js'), 'no alias').toBeFalsy();
    expect(catalog.some((d) => d.wellKnown), 'no well-known pointer').toBe(false);
  });

  it('gives generated default facets a canonical, versioned identity', () => {
    // an ssr without an authored facet gets a descriptor too — the generated default carries
    // the canonical identity of the module
    const ssr = catalog.find((d) => d.reference.type === 'ssr');
    expect(ssr.id.endsWith('/ssr'), 'ssr facet identity is versioned and typed').toBe(true);
  });
});
