// A LAYOUT is a page embedded live by a `_ns_pages_t_unit_n_<name>_v_live` node. What is pinned:
// the node's blocks land in the layout's outlet, the chrome's ids are prefixed with the node's id,
// the node's slot travels to the chrome, a missing layout leaves the body in place, a layout
// inside a layout's chrome is not expanded, the cache suffix names every layout used — and the
// preview realm can re-expand a raw document from chrome it already shows.
import { describe, expect, it } from 'vitest';
import {
  expandUnits,
  expandUnitsFrom,
  localIdOf,
  prefabLoader,
  textDigest,
  unitNameOf,
  unitOf,
  unitOwnerOf,
  unitReference,
  unitsCacheSuffix,
} from '../../content/src/units';
import type { IUnitRef } from '../../content/src/units';
import type { IModuleTreeNodeDoc } from '../../content/src/model';

const node = (id: string, reference: string, children: IModuleTreeNodeDoc[] = [], extra: Partial<IModuleTreeNodeDoc> = {}): IModuleTreeNodeDoc => ({ id, reference, children, ...extra });
const TEXT = '_ns_distrojs-ui_t_component_n_text_v_0_0_1';
const OUTLET = '_ns_distrojs-ui_t_component_n_outlet_v_0_0_1';
const STACK = '_ns_distrojs-ui_t_component_n_stack_v_0_0_1';

const blogLayout = (): IModuleTreeNodeDoc => node('blogRoot', '_ns_app_t_component_n_main_v_1', [
  node('header', TEXT, [], { settings: { text: 'header' } }),
  node('wrap', STACK, [node('slot', OUTLET)]),
  node('footer', TEXT, [], { settings: { text: 'footer' } }),
]);
const load = ({ source, name }: IUnitRef) => Promise.resolve(source === 'pages' && name === 'blog' ? { root: blogLayout(), rev: 3 } : null);

describe('unit references', () => {
  it('encode a page name and decode it back; a block of an expanded layout knows its owner', () => {
    expect(unitReference('blog')).toBe('_ns_pages_t_unit_n_blog_v_live');
    expect(unitNameOf('_ns_pages_t_unit_n_blog_v_live')).toBe('blog');
    expect(unitNameOf(TEXT)).toBeNull();
    expect(unitOwnerOf('node-3/header')).toBe('node-3');
    expect(unitOwnerOf('node-3')).toBeNull();
  });
});

describe('expandUnits', () => {
  it('puts the node\'s blocks into the outlet, prefixes the chrome, names the layout in the suffix', async () => {
    const page = node('home', '_ns_app_t_component_n_main_v_1', [
      node('node-1', unitReference('blog'), [node('node-2', TEXT, [], { settings: { text: 'article' } })]),
    ]);
    const { doc, units } = await expandUnits(page, load);
    expect(units).toEqual([{ source: 'pages', name: 'blog', rev: 3 }]);
    expect(unitsCacheSuffix(units)).toBe('+blog@3');
    expect(doc.children.map((c) => c.id)).toEqual(['node-1/header', 'node-1/wrap', 'node-1/footer']);
    const outlet = doc.children[1].children[0];
    expect(outlet.id).toBe('node-1/slot');
    expect(outlet.children.map((c) => c.id), 'the body keeps its own ids inside the outlet').toEqual(['node-2']);
  });

  it('a layout in a slot puts its chrome in that slot; a missing layout leaves the body where the node was', async () => {
    const page = node('home', '_ns_app_t_component_n_main_v_1', [
      node('node-1', unitReference('blog'), [node('node-2', TEXT)], { slot: 'footer' }),
      node('node-3', unitReference('gone'), [node('node-4', TEXT)]),
    ]);
    const { doc, units } = await expandUnits(page, load);
    expect(doc.children.slice(0, 3).every((c) => c.slot === 'footer')).toBe(true);
    expect(doc.children.slice(3).map((c) => c.id)).toEqual(['node-4']);
    expect(units.map((u) => u.name)).toEqual(['blog']);
  });

  it('one level only: a layout node inside the chrome stays raw; no outlet → the body follows the chrome', async () => {
    const nested = async (unit: IUnitRef) => (unit.name === 'outer'
      ? { root: node('r', '_ns_app_t_component_n_main_v_1', [node('inner', unitReference('blog'))]), rev: 1 }
      : load(unit));
    const page = node('home', '_ns_app_t_component_n_main_v_1', [node('node-1', unitReference('outer'), [node('node-2', TEXT)])]);
    const { doc } = await expandUnits(page, nested);
    expect(doc.children.map((c) => [c.id, c.reference])).toEqual([['node-1/inner', unitReference('blog')], ['node-2', TEXT]]);
  });
});

describe('prefabs of the code distribution', () => {
  const WORKBENCH = unitReference('workbench', 'prefabs');
  const dock = () => node('workbench', '_ns_x_t_component_n_page_v_1', [
    node('dock', '_ns_x_t_component_n_dock_v_1', [node('wb-canvas', TEXT)], { settings: { panels: [{ id: 'canvas', child: 'wb-canvas' }] } }),
  ]);
  const both = (unit: IUnitRef) => (unit.source === 'prefabs' && unit.name === 'workbench' ? Promise.resolve({ root: dock(), rev: 2711 }) : load(unit));

  it('a prefab reference names its source; a layout of the same name is another unit', async () => {
    expect(WORKBENCH).toBe('_ns_prefabs_t_unit_n_workbench_v_live');
    expect(unitOf(WORKBENCH)).toEqual({ source: 'prefabs', name: 'workbench' });
    expect(unitOf(unitReference('workbench'))).toEqual({ source: 'pages', name: 'workbench' });
    const { units } = await expandUnits(node('p', '_ns_app_t_component_n_main_v_1', [node('n', unitReference('workbench'))]), both);
    expect(units, 'no layout called workbench is published').toEqual([]);
  });

  it('expands like a layout: its blocks in place of the node, prefixed; the cache key tells it from a layout', async () => {
    const page = node('workbench-page', '_ns_app_t_component_n_main_v_1', [
      node('wb', WORKBENCH),
      node('frame', unitReference('blog'), [node('body', TEXT)]),
    ]);
    const { doc, units } = await expandUnits(page, both);
    expect(doc.children[0].id).toBe('wb/dock');
    expect(doc.children[0].children.map((c) => c.id)).toEqual(['wb/wb-canvas']);
    expect(unitsCacheSuffix(units)).toBe('+blog@3+prefabs.workbench@2711');
    // the dock's settings still name its child as authored: a block compares local ids
    expect(localIdOf(doc.children[0].children[0].id)).toBe('wb-canvas');
    expect(localIdOf('wb-canvas')).toBe('wb-canvas');
  });

  it('the loader reads <base>prefabs/<name>.unit.json, revalidates by ETag, and its revision is the digest', async () => {
    const body = JSON.stringify({ root: dock() });
    const calls: { url: string; ifNoneMatch: string | null }[] = [];
    let status = 200;
    const fakeFetch = ((url: string, init?: RequestInit) => {
      const ifNoneMatch = new Headers(init?.headers).get('If-None-Match');
      calls.push({ url, ifNoneMatch });
      if (status === 404) return Promise.resolve(new Response(null, { status: 404 }));
      if (ifNoneMatch === '"e1"') return Promise.resolve(new Response(null, { status: 304 }));
      return Promise.resolve(new Response(body, { headers: { ETag: '"e1"' } }));
    }) as unknown as typeof fetch;
    const loadPrefab = prefabLoader('https://cdn.example/platform/', fakeFetch);
    const first = await loadPrefab('workbench');
    expect(calls[0]).toEqual({ url: 'https://cdn.example/platform/prefabs/workbench.unit.json', ifNoneMatch: null });
    expect(first?.rev).toBe(textDigest(body));
    expect(first?.root.id).toBe('workbench');
    expect(await loadPrefab('workbench'), 'a 304 answers from memory').toBe(first);
    expect(calls[1].ifNoneMatch).toBe('"e1"');
    status = 404;
    expect(await loadPrefab('gone')).toBeNull();
  });
});

describe('expandUnitsFrom: the preview realm re-expands a raw document from rendered chrome', () => {
  it('refills the outlet with the new body and keeps the chrome as shown', async () => {
    const page = node('home', '_ns_app_t_component_n_main_v_1', [
      node('node-1', unitReference('blog'), [node('node-2', TEXT, [], { settings: { text: 'old' } })]),
    ]);
    const { doc: current } = await expandUnits(page, load);
    const next = node('home', '_ns_app_t_component_n_main_v_1', [
      node('node-1', unitReference('blog'), [node('node-2', TEXT, [], { settings: { text: 'new' } }), node('node-5', TEXT)]),
    ]);
    const shown = expandUnitsFrom(current, next);
    expect(shown.children.map((c) => c.id)).toEqual(['node-1/header', 'node-1/wrap', 'node-1/footer']);
    const outlet = shown.children[1].children[0];
    expect(outlet.children.map((c) => [c.id, c.settings?.text])).toEqual([['node-2', 'new'], ['node-5', undefined]]);
    // a layout the realm has never rendered stays a raw node (the next server render expands it)
    const fresh = node('home', '_ns_app_t_component_n_main_v_1', [node('node-9', unitReference('other'))]);
    expect(expandUnitsFrom(current, fresh).children[0].reference).toBe(unitReference('other'));
  });
});
