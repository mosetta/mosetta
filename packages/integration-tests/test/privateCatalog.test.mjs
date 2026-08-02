// Private catalog: private entities (server/router/ssr) carry descriptors of
// the same shape as public ones: id + reference + assets + dependencies + integrity;
// a per-entity json next to the monolith and the private/modules.json aggregate. The runner learns
// the isolate composition from it and verifies delivery integrity; the canonical router carries
// a pointer to its well-known alias.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const sri = (bytes) => `sha256-${crypto.createHash('sha256').update(bytes).digest('base64')}`;

describe('private catalog', () => {
  let state = null;
  let catalog = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
    catalog = JSON.parse(state.fs.get('private/modules.json'));
  }, 120_000);

  it('emits private descriptors with matching integrity and existing assets', () => {
    expect(Array.isArray(catalog) && catalog.length > 0, 'private/modules.json aggregate exists and is non-empty').toBe(true);

    const types = new Set(catalog.map((d) => d.reference.type));
    expect(types.has('router'), 'router in the catalog').toBe(true);
    expect(types.has('ssr'), 'ssr facet in the catalog').toBe(true);
    expect(types.has('server'), 'server monolith in the catalog (renderapp carries a server module)').toBe(true);

    for (const d of catalog) {
      const base = `private/modules/${d.id}`;
      const js = state.fs.get(`${base}/${d.id}.js`);
      expect(js, `monolith ${d.id} sits next to its descriptor`).toBeTruthy();
      expect(d.integrity, `integrity of ${d.id} is the SRI of the served monolith bytes`).toBe(sri(js));
      expect(d.dependencies, 'monolith is self-contained — no edges').toEqual([]);
      const perEntity = JSON.parse(state.fs.get(`${base}/${d.id}.json`));
      expect(perEntity, 'per-entity descriptor equals the aggregate record').toEqual(d);
      for (const a of d.assets) {
        expect(state.fs.get(`${base}/${a}`), `declared asset ${a} exists (${d.id})`).toBeTruthy();
      }
    }
  });

  it('marks the canonical router with wellKnown → private/defaultRouter.js (+ separate alias SRI)', () => {
    const canonical = catalog.filter((d) => d.wellKnown === 'defaultRouter.js');
    expect(canonical.length, 'exactly one canonical router with a wellKnown pointer').toBe(1);
    expect(canonical[0].reference.type).toBe('router');
    expect(state.fs.get('private/defaultRouter.js'), 'well-known alias exists').toBeTruthy();
    // the alias has its own bytes (its own sourceMappingURL) — its SRI lives in a separate field
    expect(
      canonical[0].wellKnownIntegrity,
      'wellKnownIntegrity is the SRI of the alias bytes themselves, not the canonical file',
    ).toBe(sri(state.fs.get('private/defaultRouter.js')));
    expect(
      canonical[0].wellKnownIntegrity,
      'alias and canonical file are different bytes, and the catalog honestly reflects that',
    ).not.toBe(canonical[0].integrity);
  });

  it('gives generated default facets a canonical, versioned identity', () => {
    // an ssr/router without an authored facet gets a descriptor too — the generated default carries
    // the canonical identity of the module
    const ssr = catalog.find((d) => d.reference.type === 'ssr');
    expect(ssr.id.includes('_t_ssr_'), 'ssr facet identity is versioned and typed').toBe(true);
  });
});
