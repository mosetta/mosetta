// THE FRAMEWORK ON A PAGE: one copy of each `@mosetta/*` package, at the highest version
// any graph of the page names — unless the page's own rule says another.
import { describe, expect, it } from 'vitest';
import { alignPage, resolveRule, withLatestTools } from '../src/versionAlignment';
import { tileDescriptorsOf, mosaicTileSlice, collectBrowserBoot } from '../src/scriptEntries';
import { resolveClosure } from '../src/router/closure';
import { defaultRootRendererOf, manifestAtLatestTools } from '../src/siteComposition';

const pkg = (name: string, version: string) => `deps/${name}@${version}`;
const DI1 = pkg('@mosetta/di', '0.0.1');
const DI2 = pkg('@mosetta/di', '0.0.2');
const REACT1 = pkg('@mosetta/react', '0.0.1');
const REACT2 = pkg('@mosetta/react', '0.0.2');
const REACT = pkg('react', '19.2.0');
const BUTTON = 'kit@0.0.1/button/component';
const UPDATER = '@mosetta/framework@0.0.2/updater/component';
const ROOT = '@mosetta/editor@0.0.1/page/component';

const catalog = tileDescriptorsOf([
  { id: ROOT, dependencies: [REACT1, DI1, REACT], integrity: 'sha-root' },
  { id: BUTTON, dependencies: [REACT1, DI1, REACT], integrity: 'sha-button' },
  { id: UPDATER, dependencies: [REACT2, DI2], integrity: 'sha-updater' },
  { id: REACT1, dependencies: [DI1, REACT], integrity: 'sha-r1' },
  { id: REACT2, dependencies: [DI2, REACT], integrity: 'sha-r2' },
  { id: DI1, dependencies: [], integrity: 'sha-d1' },
  { id: DI2, dependencies: [], integrity: 'sha-d2' },
  { id: REACT, dependencies: [], integrity: 'sha-react' },
]);
const page = (children: { id: string; reference: string }[], shared?: Record<string, unknown>) => ({
  id: 'home',
  reference: ROOT,
  ...(shared ? { settings: { versions: { shared } } } : {}),
  children: children.map((c) => ({ ...c, children: [] })),
});

describe('the framework on a page', () => {
  it('a block built with a newer framework lifts the whole page to it — one copy of each package', () => {
    const view = alignPage(page([{ id: 'b', reference: BUTTON }, { id: 'u', reference: UPDATER }]), catalog);
    expect(view.doc.settings?.versions.shared).toEqual({
      '@mosetta/react': { singleton: true, version: '0.0.2' },
      '@mosetta/di': { singleton: true, version: '0.0.2' },
    });
    // the button still NAMES 0.0.1; the aligned graph leads it to 0.0.2
    expect(view.graph[BUTTON]).toEqual([REACT2, DI2, REACT]);
    const closure = resolveClosure([BUTTON, UPDATER, ROOT], view.graph);
    expect(closure).toContain(DI2);
    expect(closure, 'the old copy is not loaded at all').not.toContain(DI1);
    expect(closure).not.toContain(REACT1);
    // the browser preloads and pins exactly that set
    const boot = collectBrowserBoot(view.doc, view.catalog);
    expect(boot.preloadPaths.map((l) => l.path).some((p) => p.includes('@mosetta/di@0.0.1'))).toBe(false);
    expect(Object.keys(mosaicTileSlice(view.doc, view.catalog))).toContain(DI2);
    expect(catalog[BUTTON].dependencies, 'the catalog itself is not touched').toEqual([REACT1, DI1, REACT]);
  });

  it('resolves dep alias edges sharing depCdnPath across releases during alignment without colliding pkg and pkg/index', () => {
    const di1SubAlias = 'deps/@mosetta/di@0.0.1/sub.js';
    const DI2_SUB = 'deps/@mosetta/di@0.0.2/sub';
    const di1IndexAlias = 'deps/@mosetta/di@0.0.1/index.js';
    const DI2_INDEX = 'deps/@mosetta/di@0.0.2/index';
    const EXTRA = 'kit@0.0.1/extra/component';
    const mixedCatalog = tileDescriptorsOf([
      { id: BUTTON, dependencies: [di1SubAlias], integrity: 'sha-button' },
      { id: EXTRA, dependencies: [di1IndexAlias], integrity: 'sha-extra' },
      { id: UPDATER, dependencies: [DI2, DI2_SUB, DI2_INDEX], integrity: 'sha-updater' },
      { id: ROOT, dependencies: [DI2], integrity: 'sha-root' },
      { id: DI2, dependencies: [], integrity: 'sha-d2' },
      { id: DI2_SUB, dependencies: [], integrity: 'sha-d2-sub' },
      { id: DI2_INDEX, dependencies: [], integrity: 'sha-d2-index' },
    ]);
    const view = alignPage(page([{ id: 'b', reference: BUTTON }, { id: 'e', reference: EXTRA }, { id: 'u', reference: UPDATER }]), mixedCatalog);
    expect(view.graph[BUTTON]).toEqual([DI2_SUB]);
    expect(view.graph[EXTRA]).toEqual([DI2_INDEX]);
    expect(view.graph[EXTRA]).not.toEqual([DI2]);
  });

  it('one version on the page: nothing to remap, the catalog and the page\'s own rule as they are', () => {
    const own = { react: { singleton: true }, '@mosetta/di': { singleton: true } };
    const view = alignPage(page([{ id: 'b', reference: BUTTON }], own), catalog);
    expect(view.catalog).toBe(catalog);
    // its neighbours, built alike, carry the very same rule — a client-side move keeps the realm
    expect(view.doc.settings?.versions.shared).toEqual(own);
    expect(alignPage(page([{ id: 'b', reference: BUTTON }]), catalog).doc.settings?.versions.shared, 'a page that said nothing').toEqual({});
  });

  it('the page\'s own rule: a key of its own keeps the family\'s highest; a version of its own wins; the rest stays', () => {
    const { shared, remap } = resolveRule(
      { '@mosetta/di': { singleton: true }, react: { singleton: true } },
      [DI1, DI2, REACT1, REACT2, REACT],
    );
    expect(shared['@mosetta/di'], 'under the page\'s own key').toEqual({ singleton: true, version: '0.0.2' });
    expect(shared.react, 'a package outside the family, as the page said').toEqual({ singleton: true });
    expect(shared['@mosetta/react'], 'settled too, though the page named no rule of its own for it').toEqual({ singleton: true, version: '0.0.2' });
    expect(remap.get(DI1)).toBe(DI2);

    const pinned = resolveRule({ '@mosetta/di': { singleton: true, version: '0.0.1' } }, [DI1, DI2]);
    expect(pinned.shared['@mosetta/di']).toEqual({ singleton: true, version: '0.0.1' });
    expect(pinned.remap.get(DI2), 'pinned down by the page').toBe(DI1);
  });
});

describe('tools are always their latest', () => {
  const tools = tileDescriptorsOf([
    { id: '@mosetta/editor@0.0.1/__palette__/distribution', reference: { type: 'distribution', namespace: '@mosetta/editor' }, internal: true },
    { id: '@mosetta/editor@0.0.1/page/component', dependencies: [] },
    { id: '@mosetta/editor@0.0.2/page/component', dependencies: [] },
    { id: '@mosetta/editor@0.0.2/hostFallback/component', dependencies: [] },
    { id: 'kit@0.0.1/button/component', dependencies: [] },
    { id: 'kit@0.0.2/button/component', dependencies: [] },
  ]);

  it('the editor\'s page root and fallback at the latest the catalog has; content blocks keep their version', () => {
    const doc = {
      id: 'home',
      reference: '@mosetta/editor@0.0.1/page/component',
      fallback: '@mosetta/editor@0.0.1/hostFallback/component',
      children: [{ id: 'b', reference: 'kit@0.0.1/button/component', children: [] }],
    };
    const led = withLatestTools(doc, tools);
    expect(led.reference).toBe('@mosetta/editor@0.0.2/page/component');
    expect(led.fallback, 'even a version no longer in the catalog').toBe('@mosetta/editor@0.0.2/hostFallback/component');
    expect(led.children[0], 'a content block, exactly as placed').toBe(doc.children[0]);
    expect(withLatestTools(led, tools), 'already at the latest: the very document').toBe(led);
  });

  it('the runner picks the site\'s engine by the root at its latest — the newest editor renders every page', () => {
    const roots = { v: 1 as const, pages: { home: { root: '@mosetta/editor@0.0.1/page/component', refs: ['@mosetta/editor@0.0.1/page/component', 'kit@0.0.1/button/component'] } }, prefabs: {} };
    const led = manifestAtLatestTools(roots, tools);
    expect(led.pages.home.root).toBe('@mosetta/editor@0.0.2/page/component');
    expect(led.pages.home.refs).toEqual(['@mosetta/editor@0.0.2/page/component', 'kit@0.0.1/button/component']);
    expect(defaultRootRendererOf(led)).toBe('@mosetta/editor@0.0.2/page/ssr');
  });
});
