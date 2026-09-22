// A LAYOUT is a page embedded live by a `_ns_pages_t_unit_n_<name>_v_live` node. What is pinned:
// the node's blocks land in the layout's outlet, the chrome's ids are prefixed with the node's id,
// the node's slot travels to the chrome, a missing layout leaves the body in place, a layout
// inside a layout's chrome is not expanded, the cache suffix names every layout used — and the
// preview realm can re-expand a raw document from chrome it already shows.
import { describe, expect, it } from 'vitest';
import {
  expandUnits,
  expandUnitsFrom,
  unitNameOf,
  unitOwnerOf,
  unitReference,
  unitsCacheSuffix,
} from '../../content/src/units';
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
const load = (name: string) => Promise.resolve(name === 'blog' ? { root: blogLayout(), rev: 3 } : null);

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
    expect(units).toEqual([{ name: 'blog', rev: 3 }]);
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
    const nested = async (name: string) => (name === 'outer'
      ? { root: node('r', '_ns_app_t_component_n_main_v_1', [node('inner', unitReference('blog'))]), rev: 1 }
      : load(name));
    const page = node('home', '_ns_app_t_component_n_main_v_1', [node('node-1', unitReference('outer'), [node('node-2', TEXT)])]);
    const { doc } = await expandUnits(page, nested);
    expect(doc.children.map((c) => [c.id, c.reference])).toEqual([['node-1/inner', unitReference('blog')], ['node-2', TEXT]]);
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
