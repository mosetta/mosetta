// Build extensibility — mosetta.build.mjs hooks (unified esbuild API).
//  - plugins: user esbuild plugins run BEFORE the framework chain (a toy ".magic compiler");
//  - assetExtensions (mosetta.json, data knob): a custom asset type without any plugin;
//  - esbuildOptions: transforms the composed esbuild options (e.g. an ssr facet's banner);
//  - invariant guard: a hook breaking the passive factory registration fails the build LOUDLY,
//    pointing at mosetta.build.mjs; the second build() in the SAME process also proves the
//    mtime cache-bust re-import of the config.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { loadBuildConfig } from '../../cli/src/buildConfigLoader.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'buildconfig');
const cfgFile = path.join(root, 'mosetta.build.mjs');
const cfgOriginal = fs.readFileSync(cfgFile, 'utf8');

const FULL = '_ns_bcfg_t_component_n_hello_v_0_0_1';

describe('mosetta.build.mjs extensibility', () => {
  afterAll(() => {
    fs.writeFileSync(cfgFile, cfgOriginal);
  });

  it('runs plugins (.magic) + assetExtensions (.txt) + esbuildOptions (banner) on a clean build', async () => {
    const state = await build(root, { ...nodeBinding, buildConfig: await loadBuildConfig(root), log: () => {} });
    const art = state.fs.get(`public/modules/${FULL}/${FULL}.js`);
    expect(art.includes('HELLO MAGIC'), 'plugins toy compiler ran (onLoad hook on .magic)').toBe(true);
    expect(
      [...state.fs.files.keys()].some((k) => k.startsWith(`public/modules/${FULL}/`) && k.endsWith('.txt')),
      'assetExtensions (mosetta.json) co-located the .txt asset without any plugin',
    ).toBe(true);
    const SSR = '_ns_bcfg_t_ssr_n_main_v_0_0_1';
    expect(
      state.fs.get(`private/modules/${SSR}/${SSR}.js`).startsWith('// TAGGED-BY-HOOK'),
      'esbuildOptions hook reached the ssr monolith (banner)',
    ).toBe(true);
  }, COLD_BUILD_TIMEOUT);

  it('trips the invariant guard loudly and re-imports the config fresh (mtime cache-bust)', async () => {
    await new Promise((r) => setTimeout(r, 10)); // distinct mtime → distinct cache-bust URL
    fs.writeFileSync(cfgFile, 'export default {\n'
      + '  plugins: () => [{\n'
      + '    name: \'magic\',\n'
      + '    setup(build) { build.onLoad({ filter: /\\.magic$/ }, () => ({ contents: \'export const NOTE = "x";\', loader: \'js\' })); },\n'
      + '  }],\n'
      + '  esbuildOptions: (options, { target }) => (target === \'module\' ? { ...options, banner: { js: \'// busted\' } } : options),\n'
      + '};\n');
    try {
      await assert.rejects(
        async () => build(root, { ...nodeBinding, buildConfig: await loadBuildConfig(root), log: () => {} }),
        (e) => /passive factory registration/.test(e.message) && e.message.includes('mosetta.build.mjs'),
        'breaking the passive factory invariant must fail the build and point at the config',
      );
    } finally {
      fs.writeFileSync(cfgFile, cfgOriginal);
    }
  }, COLD_BUILD_TIMEOUT);
});
