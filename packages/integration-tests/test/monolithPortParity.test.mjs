// Private monoliths resolve THROUGH THE PORT, not via esbuild's own resolver.
// Pin on equivalence: the same build with and without the port must produce the same bytes.
//
// Why exactly this. `host.resolve` works with the `require` condition (node resolution), while
// esbuild uses its own condition set. On the current closure they agree, but a package with
// conditional `exports` (`browser`/`import`/`require` pointing at different files) would split
// them SILENTLY: the artifact would build from a different source. This test is where such a
// divergence becomes loud.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

// twin engine: the same build options, but WITHOUT the port plugin — esbuild resolves by itself
const withoutPort = {
  ...nodeBinding.engine,
  bundle: (options) => nodeBinding.engine.bundle({
    ...options,
    plugins: (options.plugins ?? []).filter((p) => p.name !== 'mosetta-port-resolve-esbuild'),
  }),
};

const privateOf = (state) => [...state.fs.files]
  .filter(([rel]) => rel.startsWith('private/') && rel.endsWith('.mjs'))
  .sort(([a], [b]) => a.localeCompare(b));

describe('monolith port-resolution parity', () => {
  let a = null;
  let b = null;

  beforeAll(async () => {
    const viaPort = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
    const viaEsbuild = await build(root, { ...nodeBinding, engine: withoutPort, mode: 'production', log: () => {} });
    a = privateOf(viaPort);
    b = privateOf(viaEsbuild);
  }, 2 * COLD_BUILD_TIMEOUT);

  it('produces the same set of private monoliths with and without the port', () => {
    expect(a.length > 0, 'the fixture must produce at least one private monolith').toBe(true);
    expect(a.map(([rel]) => rel), 'private artifact composition matches').toEqual(b.map(([rel]) => rel));
  });

  it('port resolution is byte-for-byte equivalent to esbuild own resolution', () => {
    for (let i = 0; i < a.length; i++) {
      const [rel, code] = a[i];
      expect(
        code,
        `monolith ${rel}: port resolution diverged from esbuild resolution — likely a package with conditional exports`,
      ).toBe(b[i][1]);
    }
  });

  it('the port plugin actually participates in every monolith build (test is not a tautology)', async () => {
    const sawPlugin = [];
    await build(root, {
      ...nodeBinding,
      mode: 'production',
      log: () => {},
      engine: {
        ...nodeBinding.engine,
        bundle: (options) => {
          sawPlugin.push((options.plugins ?? []).some((p) => p.name === 'mosetta-port-resolve-esbuild' || p.name === 'mosetta-port-resolve-client'));
          return nodeBinding.engine.bundle(options);
        },
      },
    });
    expect(
      sawPlugin.length > 0 && sawPlugin.every(Boolean),
      'every monolith build must carry the port plugin',
    ).toBe(true);
  }, COLD_BUILD_TIMEOUT);
});
