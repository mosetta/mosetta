// THE FRAMEWORK ON A PAGE (ADR-0061): one copy of each `@mosetta/*` package, at the highest version
// any graph of the page names — unless the page's own rule says another.
import { describe, expect, it } from 'vitest';
import { alignPage, resolveRule, withLatestTools } from '../../server/src/versionAlignment';
import { tileDescriptorsOf, mosaicTileSlice, collectBrowserBoot } from '../../server/src/scriptEntries';
import { resolveClosure } from '../../server/src/router/closure';
import { defaultRootRendererOf, manifestAtLatestTools } from '../../server/src/siteComposition';

const pkg = (name: string, version: string) => `_ns_package_t_package_n_${name}_v_${version}`;
const DI1 = pkg('a_mosetta_di', '0_0_1');
const DI2 = pkg('a_mosetta_di', '0_0_2');
const REACT1 = pkg('a_mosetta_react', '0_0_1');
const REACT2 = pkg('a_mosetta_react', '0_0_2');
const REACT = pkg('react', '19_2_0');
const BUTTON = '_ns_kit_t_component_n_button_v_0_0_1';
const UPDATER = '_ns_mosetta-framework_t_component_n_updater_v_0_0_2';
const ROOT = '_ns_mosetta-editor_t_component_n_page_v_0_0_1';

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
      a_mosetta_react: { singleton: true, version: '0.0.2' },
      a_mosetta_di: { singleton: true, version: '0.0.2' },
    });
    // the button still NAMES 0.0.1; the aligned graph leads it to 0.0.2
    expect(view.graph[BUTTON]).toEqual([REACT2, DI2, REACT]);
    const closure = resolveClosure([BUTTON, UPDATER, ROOT], view.graph);
    expect(closure).toContain(DI2);
    expect(closure, 'the old copy is not loaded at all').not.toContain(DI1);
    expect(closure).not.toContain(REACT1);
    // the browser preloads and pins exactly that set
    const boot = collectBrowserBoot(view.doc, view.catalog);
    expect(boot.preloadPaths.map((l) => l.path).some((p) => p.includes('a_mosetta_di_v_0_0_1'))).toBe(false);
    expect(Object.keys(mosaicTileSlice(view.doc, view.catalog))).toContain(DI2);
    expect(catalog[BUTTON].dependencies, 'the catalog itself is not touched').toEqual([REACT1, DI1, REACT]);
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
    expect(shared['a_mosetta_react'], 'settled too, though the page named no rule of its own for it').toEqual({ singleton: true, version: '0.0.2' });
    expect(remap.get(DI1)).toBe(DI2);

    const pinned = resolveRule({ '@mosetta/di': { singleton: true, version: '0.0.1' } }, [DI1, DI2]);
    expect(pinned.shared['@mosetta/di']).toEqual({ singleton: true, version: '0.0.1' });
    expect(pinned.remap.get(DI2), 'pinned down by the page').toBe(DI1);
  });
});

describe('tools are always their latest', () => {
  const tools = tileDescriptorsOf([
    { id: '_ns_mosetta-editor_t_distribution_n_mosetta-editor_v_0_0_1', reference: { type: 'distribution', namespace: 'mosetta-editor' }, internal: true },
    { id: '_ns_mosetta-editor_t_component_n_page_v_0_0_1', dependencies: [] },
    { id: '_ns_mosetta-editor_t_component_n_page_v_0_0_2', dependencies: [] },
    { id: '_ns_mosetta-editor_t_component_n_hostFallback_v_0_0_2', dependencies: [] },
    { id: '_ns_kit_t_component_n_button_v_0_0_1', dependencies: [] },
    { id: '_ns_kit_t_component_n_button_v_0_0_2', dependencies: [] },
  ]);

  it('the editor\'s page root and fallback at the latest the catalog has; content blocks keep their version', () => {
    const doc = {
      id: 'home',
      reference: '_ns_mosetta-editor_t_component_n_page_v_0_0_1',
      fallback: '_ns_mosetta-editor_t_component_n_hostFallback_v_0_0_1',
      children: [{ id: 'b', reference: '_ns_kit_t_component_n_button_v_0_0_1', children: [] }],
    };
    const led = withLatestTools(doc, tools);
    expect(led.reference).toBe('_ns_mosetta-editor_t_component_n_page_v_0_0_2');
    expect(led.fallback, 'even a version no longer in the catalog').toBe('_ns_mosetta-editor_t_component_n_hostFallback_v_0_0_2');
    expect(led.children[0], 'a content block, exactly as placed').toBe(doc.children[0]);
    expect(withLatestTools(led, tools), 'already at the latest: the very document').toBe(led);
  });

  it('the runner picks the site\'s engine by the root at its latest — the newest editor renders every page', () => {
    const roots = { v: 1 as const, pages: { home: { root: '_ns_mosetta-editor_t_component_n_page_v_0_0_1', refs: ['_ns_mosetta-editor_t_component_n_page_v_0_0_1', '_ns_kit_t_component_n_button_v_0_0_1'] } }, prefabs: {} };
    const led = manifestAtLatestTools(roots, tools);
    expect(led.pages.home.root).toBe('_ns_mosetta-editor_t_component_n_page_v_0_0_2');
    expect(led.pages.home.refs).toEqual(['_ns_mosetta-editor_t_component_n_page_v_0_0_2', '_ns_kit_t_component_n_button_v_0_0_1']);
    expect(defaultRootRendererOf(led)).toBe('_ns_mosetta-editor_t_ssr_n_page_v_0_0_2');
  });
});
