// Shared css + the unified catalog. Pins:
//  1) real renderapp build: css dependencies are catalog ENTITIES (emitted once per closure,
//     deduped by full-id, WITHOUT re-scoping, co-located descriptor reference.type='css');
//     the edge to it lives in the module descriptor's dependencies; authored styles stay
//     in the module's assets;
//  2) collectBrowserBoot/catalog: cascade (css entities before module css), dedup across
//     modules, css entities never enter the js preload; mosaicTileSlice carries the closure
//     (lazy included) and is accepted by tileDescriptorsOf on par with the aggregate array.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const BTN = '_ns_mosetta-ui_t_component_n_button_v_0_0_9';
const CARD = '_ns_mosetta-ui_t_component_n_card_v_0_0_9';
const HELLO = '_ns_renderfx_t_component_n_hello_v_0_0_1';

describe('shared css entities', () => {
  let state = null;
  let catalog = null;

  function isCssId(d) {
    return d.includes('.css_v_');
  }

  beforeAll(async () => {
    // 1) — a real build
    state = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
    const entities = JSON.parse(state.fs.get('public/modules.json'));
    catalog = Object.fromEntries(entities.map((e) => [e.id, e]));
  }, COLD_BUILD_TIMEOUT);

  it('emits css dependencies as catalog entities: dedup, unscoped, descriptors, authored styles intact', () => {
    const btnCss = catalog[BTN].dependencies.filter(isCssId);
    expect(btnCss.length, `button css → base + button slice entities (got: ${btnCss.join(', ')})`).toBe(2);
    const cardCss = catalog[CARD].dependencies.filter(isCssId);
    expect(cardCss[0], 'base.css entity deduped across the whole ui-kit (one full-id)').toBe(btnCss[0]);
    expect(cardCss[1], 'component slice entities are distinct (button vs card)').not.toBe(btnCss[1]);
    expect((catalog[BTN].assets ?? []).some((a) => a.endsWith('.css')), 'button has no per-module css anymore').toBe(false);
    expect((catalog[HELLO].assets ?? []).includes(`${HELLO}.css`), 'authored module styles stay per-module (assets)').toBe(true);

    const baseId = btnCss[0];
    const sharedCss = state.fs.get(`public/modules/${baseId}/${baseId}.css`);
    expect(sharedCss.includes('.dui-root'), 'library css content shipped').toBe(true);
    expect(sharedCss.includes(`.${BTN} `), 'shared css is NOT re-scoped per module').toBe(false);
    const cssDescriptor = JSON.parse(state.fs.get(`public/modules/${baseId}/${baseId}.json`));
    expect(cssDescriptor.reference.type, 'css entity carries a co-located descriptor').toBe('css');
    expect(cssDescriptor.assets.includes(`${baseId}.css`), 'css entity lists its stylesheet asset').toBe(true);
  });

  // 2) — cascade/dedup/preload/slice via collectBrowserBoot (id forms are real, the cascade layer
  // is deterministic by the canonical name)
  it('collectBrowserBoot/mosaicTileSlice: cascade, dedup, no css preload, slice parity', async () => {
    const bundled = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'scriptEntries.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
    });
    const { collectBrowserBoot, tileDescriptorsOf, mosaicTileSlice } = await import(
      `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

    const CSSDEP = '_ns_package_t_package_n_a_lib_x.css_v_1_0_0';
    const raw = [
      { id: 'A', assets: ['A.css'], dependencies: [CSSDEP] },
      { id: 'B', dependencies: [CSSDEP] },
      { id: CSSDEP, reference: { type: 'css' }, assets: [`${CSSDEP}.css`] },
    ];
    const cat = tileDescriptorsOf(raw);
    const page = { reference: 'A', children: [{ reference: 'B', children: [] }, { reference: 'L', lazy: true, children: [] }] };
    const boot = collectBrowserBoot(page, cat);
    expect(boot.stylePaths.map((l) => l.path), 'cascade: css entity first, deduped across modules, then module css')
      .toEqual([`modules/${CSSDEP}/${CSSDEP}.css`, 'modules/A/A.css']);
    expect(boot.preloadPaths.some((l) => l.path.includes('.css_v_')), 'css entities carry no js artifact to preload').toBe(false);

    const slice = mosaicTileSlice(page, cat);
    expect(Object.keys(slice).sort(), 'slice = page closure (lazy ref kept, unknown ids dropped)').toEqual([CSSDEP, 'A', 'B'].sort());
    const bootFromSlice = collectBrowserBoot(page, tileDescriptorsOf(slice));
    expect(bootFromSlice.stylePaths.map((l) => l.path), 'the envelope slice drives the SAME decisions').toEqual(boot.stylePaths.map((l) => l.path));
  });
});
