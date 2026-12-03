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
import { artifactKeyOf, tileScopeClass } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_VERSION } from './harness/editorVersion.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

const BTN = `@mosetta/ui-kit-react@${KIT_VERSION}/button/component`;
const CARD = `@mosetta/ui-kit-react@${KIT_VERSION}/card/component`;
const HELLO = '@fixture/renderapp@0.0.1/hello/component';

describe('shared css entities', () => {
  let state = null;
  let catalog = null;

  function isCssId(d) {
    return d.startsWith('deps/') && d.endsWith('.css');
  }

  beforeAll(async () => {
    // 1) — a real build
    state = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
    const entities = readThreeTierCatalogFromMemFs(state.fs, 'public');
    catalog = Object.fromEntries(entities.map((e) => [e.id, e]));
  }, COLD_BUILD_TIMEOUT);

  it('emits css dependencies as catalog entities: dedup, unscoped, descriptors, authored styles intact', () => {
    const btnCss = catalog[BTN].dependencies.filter(isCssId);
    expect(btnCss.length, `button css → base + button slice entities (got: ${btnCss.join(', ')})`).toBe(2);
    const cardCss = catalog[CARD].dependencies.filter(isCssId);
    expect(cardCss[0], 'base.css entity deduped across the whole ui-kit (one full-id)').toBe(btnCss[0]);
    expect(cardCss[1], 'component slice entities are distinct (button vs card)').not.toBe(btnCss[1]);
    expect((catalog[BTN].assets ?? []).some((a) => a.endsWith('.css')), 'button has no per-module css anymore').toBe(false);
    expect((catalog[HELLO].assets ?? []).includes('hello.styles.css'), 'authored module styles stay per-module (assets)').toBe(true);

    const baseId = btnCss[0];
    const cssKey = artifactKeyOf(baseId, 'css');
    const sharedCss = state.fs.get(`public/${cssKey}`);
    expect(sharedCss.includes('.dui-root'), 'library css content shipped').toBe(true);
    expect(sharedCss.includes(`.${tileScopeClass(BTN)} `), 'shared css is NOT re-scoped per module').toBe(false);
    const cssDescriptor = JSON.parse(state.fs.get(`public/${artifactKeyOf(baseId, 'json')}`));
    expect(cssDescriptor.reference.type, 'css entity carries a co-located descriptor').toBe('css');
    expect(cssDescriptor.assets.includes(path.posix.basename(cssKey)), 'css entity lists its stylesheet asset').toBe(true);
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

    const CSSDEP = 'deps/a-lib@1.0.0/x.css';
    const COMP_A = 'app@1.0.0/a/component';
    const COMP_B = 'app@1.0.0/b/component';
    const COMP_L = 'app@1.0.0/lazy/component';
    const raw = [
      { id: COMP_A, assets: ['a.styles.css'], dependencies: [CSSDEP] },
      { id: COMP_B, dependencies: [CSSDEP] },
      { id: CSSDEP, reference: { type: 'css' }, assets: ['x.css'] },
    ];
    const cat = tileDescriptorsOf(raw);
    const page = { reference: COMP_A, children: [{ reference: COMP_B, children: [] }, { reference: COMP_L, lazy: true, children: [] }] };
    const boot = collectBrowserBoot(page, cat);
    expect(boot.stylePaths.map((l) => l.path), 'cascade: css entity first, deduped across modules, then module css')
      .toEqual(['deps/a-lib@1.0.0/x.css', 'app@1.0.0/a/a.styles.css']);
    expect(boot.preloadPaths.some((l) => l.path.endsWith('.css')), 'css entities carry no js artifact to preload').toBe(false);

    const slice = mosaicTileSlice(page, cat);
    expect(Object.keys(slice).sort(), 'slice = page closure (lazy ref kept, unknown ids dropped)').toEqual([CSSDEP, COMP_A, COMP_B].sort());
    const bootFromSlice = collectBrowserBoot(page, tileDescriptorsOf(slice));
    expect(bootFromSlice.stylePaths.map((l) => l.path), 'the envelope slice drives the SAME decisions').toEqual(boot.stylePaths.map((l) => l.path));
  });
});
