// Live two-version fixture: module A built against react@18 and module B against
// react@19 on the same page, loaded through `@mosetta/runtime/loader`. Proves that a
// singleton policy collapses both to one instance, and that without it the two versions coexist.
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tileArtifactPath } from '@mosetta/core/naming';
import { createFileModuleLoader } from './harness/fileLoader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = pathToFileURL(path.join(here, 'fixtures', 'multiversion', 'modules')).href.replace(/\/?$/, '/');

const A = 'app@0.0.1/a/component';
const B = 'app@0.0.1/b/component';
const modUrl = (full) => `${base}${tileArtifactPath(full)}`;

async function run(config) {
  const loader = createFileModuleLoader({ base, config, warn: () => {} });
  const a = await loader.import(modUrl(A));
  const b = await loader.import(modUrl(B));
  return { a, b };
}

describe('multiversion collapse via the factory module loader', () => {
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
