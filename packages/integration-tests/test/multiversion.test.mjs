// Live two-version fixture: module A built against react@18 and module B against
// react@19 on the same page, loaded through REAL SystemJS via the resolve hook. Proves that a
// singleton policy collapses both to one instance, and that without it the two versions coexist.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { installResolver } from '@distrojs/runtime/resolver';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = pathToFileURL(path.join(here, 'fixtures', 'multiversion')).href.replace(/\/?$/, '/');
const require = createRequire(import.meta.url);

const A = '_ns_app_t_component_n_a_v_0_0_1';
const B = '_ns_app_t_component_n_b_v_0_0_1';
const modUrl = (full) => `${base}modules/${full}/${full}.js`;

// fresh SystemJS (empty registry) per scenario — re-eval the node bundle, which makes a new instance
function freshSystem() {
  const p = require.resolve('systemjs/dist/system-node.cjs');
  const extra = require.resolve('systemjs/dist/extras/named-register.js');
  delete require.cache[p];
  delete require.cache[extra];
  delete globalThis.System;
  require(p);
  require(extra); // artifacts are NAMED registers (SSR stage 1)
  return globalThis.System;
}

async function run(config) {
  const System = freshSystem();
  installResolver(System, { base, config, warn: () => {} });
  const a = await System.import(modUrl(A));
  const b = await System.import(modUrl(B));
  return { a, b };
}

describe('multiversion collapse via the resolve hook', () => {
  it('isolatable (no policy): react@18 + react@19 coexist as two instances', async () => {
    const { a, b } = await run(undefined);
    expect(a.marker, 'A links react@18').toBe('react@18');
    expect(b.marker, 'B links react@19').toBe('react@19');
    expect(a.react, 'two distinct react instances coexist').not.toBe(b.react);
  });

  it('singleton react→19.2.0: react@18 collapses to one shared react@19 instance', async () => {
    const { a, b } = await run({ shared: { react: { singleton: true, version: '19.2.0' } } });
    expect(a.marker, 'A built vs react@18 now links react@19 (collapsed)').toBe('react@19');
    expect(b.marker, 'B links react@19').toBe('react@19');
    expect(a.react, 'single shared react instance across both modules').toBe(b.react);
  });
});
