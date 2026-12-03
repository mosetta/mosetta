// A LIVE PREFAB is embedded by a `<author>@live/<name>/prefab` node. What is pinned: the
// node's blocks land in the prefab's outlet, the prefab's ids are prefixed with the node's id, the
// node's slot travels to them, a missing prefab leaves the body in place, a prefab inside a
// prefab is not expanded, an instance sets ONLY the open fields, the cache suffix names every
// prefab used — and the preview realm can re-expand a raw document from blocks it already shows.
import { describe, expect, it } from 'vitest';
import { CANONICAL_REFERENCE_RE } from '../src/modelCatalog';
import {
  localIdOf,
  pageAsPrefab,
  prefabAsPage,
  prefabReference,
  projectNamespaceOf,
  textDigest,
  UnitExpander,
  UnitLoaders,
  unitNameOf,
  unitOf,
  unitOwnerOf,
  unitsCacheSuffix,
} from '../src/units';
import type { IUnitRef } from '../src/units';
import type { IBlueprintNodeDoc } from '../src/model';

const node = (id: string, reference: string, children: IBlueprintNodeDoc[] = [], extra: Partial<IBlueprintNodeDoc> = {}): IBlueprintNodeDoc => ({ id, reference, children, ...extra });
const TEXT = '@mosetta/ui@0.0.1/text/component';
const OUTLET = '@mosetta/ui@0.0.1/outlet/component';
const STACK = '@mosetta/ui@0.0.1/stack/component';
const BUTTON = '@mosetta/ui@0.0.1/button/component';
const MAIN = 'app@1.0.0/main/component';
const FRAME = prefabReference('acme', 'blogFrame');

const blogFrame = (): IBlueprintNodeDoc => node('frameRoot', MAIN, [
  node('header', TEXT, [], { settings: { text: 'header' } }),
  node('wrap', STACK, [node('slot', OUTLET)]),
  node('footer', TEXT, [], { settings: { text: 'footer' } }),
]);
const load = ({ namespace, name }: IUnitRef) => Promise.resolve(namespace === 'acme' && name === 'blogFrame' ? { root: blogFrame(), rev: 3 } : null);

describe('prefab references', () => {
  it('name the author and the prefab; a block of an expanded prefab knows its owner', () => {
    expect(FRAME).toBe('acme@live/blogFrame/prefab');
    expect(unitOf(FRAME)).toEqual({ namespace: 'acme', name: 'blogFrame' });
    expect(unitOf('@mosetta/editor@live/workbench/prefab')).toEqual({ namespace: '@mosetta/editor', name: 'workbench' });
    expect(unitNameOf(TEXT)).toBeNull();
    expect(unitOf('pages@live/blog/unit'), 'the old source-named form is gone').toBeNull();
    expect(unitOwnerOf('node-3/header')).toBe('node-3');
    expect(unitOwnerOf('node-3')).toBeNull();
    expect(localIdOf('wb/wb-canvas')).toBe('wb-canvas');
  });

  it('the project\'s own namespace is what its content config names', () => {
    expect(projectNamespaceOf({ namespace: 'acme', languages: ['en'] })).toBe('acme');
    expect(projectNamespaceOf({ namespace: '@acme/site', languages: ['en'] })).toBe('@acme/site');
    expect(projectNamespaceOf({ namespace: 'Bad Name' })).toBeNull();
    expect(projectNamespaceOf(null)).toBeNull();
  });
});

describe('UnitExpander.expand', () => {
  it('puts the node\'s blocks into the outlet, prefixes the prefab\'s, names the prefab in the suffix', async () => {
    const page = node('home', MAIN, [
      node('node-1', FRAME, [node('node-2', TEXT, [], { settings: { text: 'article' } })]),
    ]);
    const { doc, units } = await UnitExpander.expand(page, load);
    expect(units).toEqual([{ namespace: 'acme', name: 'blogFrame', rev: 3 }]);
    expect(unitsCacheSuffix(units)).toBe('+acme.blogFrame@3');
    expect(doc.children.map((c) => c.id)).toEqual(['node-1/header', 'node-1/wrap', 'node-1/footer']);
    const outlet = doc.children[1].children[0];
    expect(outlet.id).toBe('node-1/slot');
    expect(outlet.children.map((c) => c.id), 'the body keeps its own ids inside the outlet').toEqual(['node-2']);
  });

  it('a prefab in a slot puts its blocks in that slot; a missing prefab leaves the body where the node was', async () => {
    const page = node('home', MAIN, [
      node('node-1', FRAME, [node('node-2', TEXT)], { slot: 'footer' }),
      node('node-3', prefabReference('acme', 'gone'), [node('node-4', TEXT)]),
    ]);
    const { doc, units } = await UnitExpander.expand(page, load);
    expect(doc.children.slice(0, 3).every((c) => c.slot === 'footer')).toBe(true);
    expect(doc.children.slice(3).map((c) => c.id)).toEqual(['node-4']);
    expect(units.map((u) => u.name)).toEqual(['blogFrame']);
  });

  it('one level only: a prefab node inside a prefab stays raw; no outlet → the body follows', async () => {
    const nested = async (unit: IUnitRef) => (unit.name === 'outer'
      ? { root: node('r', MAIN, [node('inner', FRAME)]), rev: 1 }
      : load(unit));
    const page = node('home', MAIN, [node('node-1', prefabReference('acme', 'outer'), [node('node-2', TEXT)])]);
    const { doc } = await UnitExpander.expand(page, nested);
    expect(doc.children.map((c) => [c.id, c.reference])).toEqual([['node-1/inner', FRAME], ['node-2', TEXT]]);
  });

  it('an instance sets the open fields only — never the prefab\'s other settings', async () => {
    const buttonPrefab = () => Promise.resolve({
      root: node('r', MAIN, [node('btn', BUTTON, [], { settings: { text: 'Button', href: '/', styles: { root: { base: { color: 'red' } } } } })]),
      rev: 2,
      fields: [{ node: 'btn', setting: 'text', label: 'Text' }, { node: 'btn', setting: 'href', label: 'Address' }],
    });
    const page = node('p', MAIN, [
      node('buy', prefabReference('acme', 'cta'), [], { settings: { fields: { btn: { text: 'Buy now', href: '/buy', styles: { root: { base: { color: 'blue' } } } } } } }),
    ]);
    const { doc } = await UnitExpander.expand(page, buttonPrefab);
    expect(doc.children[0].id).toBe('buy/btn');
    expect(doc.children[0].settings).toEqual({ text: 'Buy now', href: '/buy', styles: { root: { base: { color: 'red' } } } });
  });
});

describe('UnitExpander.expandFrom: the preview realm re-expands a raw document from rendered blocks', () => {
  it('refills the outlet with the new body, the fields with the instance\'s new values', async () => {
    const page = node('home', MAIN, [node('node-1', FRAME, [node('node-2', TEXT)], { settings: { fields: { header: { text: 'first' } } } })]);
    const { doc: current } = await UnitExpander.expand(page, () => Promise.resolve({ root: blogFrame(), rev: 1, fields: [{ node: 'header', setting: 'text', label: 'Header' }] }));
    expect(current.children[0].settings).toEqual({ text: 'first' });
    const next = node('home', MAIN, [node('node-1', FRAME, [node('node-2', TEXT), node('node-5', TEXT)], { settings: { fields: { header: { text: 'typed' } } } })]);
    const re = UnitExpander.expandFrom(current, next);
    expect(re.children.map((c) => c.id)).toEqual(['node-1/header', 'node-1/wrap', 'node-1/footer']);
    expect(re.children[0].settings).toEqual({ text: 'typed' });
    expect(re.children[1].children[0].children.map((c) => c.id)).toEqual(['node-2', 'node-5']);
  });
});

describe('UnitExpander.expandFrom: prefabs nested through an outlet', () => {
  it('a frame placed in another prefab\'s outlet is re-expanded too', async () => {
    const THEME = prefabReference('acme', 'theme');
    const theme = () => node('t', MAIN, [node('wrap', STACK, [node('out', OUTLET)])]);
    const loadBoth = (unit: IUnitRef) => (unit.name === 'theme' ? Promise.resolve({ root: theme(), rev: 1 }) : load(unit));
    const page = node('home', MAIN, [node('site', THEME, [node('frame', FRAME, [node('body', TEXT)])])]);
    const { doc: current } = await UnitExpander.expand(page, loadBoth);
    const next = node('home', MAIN, [node('site', THEME, [node('frame', FRAME, [node('body', TEXT), node('more', TEXT)])])]);
    const re = UnitExpander.expandFrom(current, next);
    const ids = (n: IBlueprintNodeDoc): string[] => [n.id, ...(n.children ?? []).flatMap(ids)];
    expect(ids(re), 'no raw prefab node is left').not.toContain('frame');
    expect(ids(re)).toEqual(expect.arrayContaining(['site/wrap', 'site/out', 'frame/header', 'frame/slot', 'body', 'more']));
  });
});

describe('a prefab in the editor: a page\'s shape and back', () => {
  it('opens as a page whose root is its root, and is stored as the prefab it was', () => {
    const draft = {
      root: blogFrame(),
      fields: [{ node: 'header', setting: 'text', label: 'Header' }],
      seq: 4,
      createdAt: '2026-09-30T10:00:00.000Z',
      baseRev: 2,
    };
    const page = prefabAsPage(draft);
    expect(page.id).toBe('frameRoot');
    expect(page.pattern, 'previewed at the site\'s root').toBe('/');
    expect(page.children.map((c) => c.id)).toEqual(['header', 'wrap', 'footer']);
    expect(page.fields).toEqual(draft.fields);
    expect(page.seq).toBe(4);
    expect(pageAsPrefab(page), 'the round trip loses nothing and adds nothing').toEqual(draft);
  });

  it('what a page alone has — its route, its head — never reaches the prefab', () => {
    const page = { ...prefabAsPage({ root: blogFrame() }), meta: { title: 'x' }, fallback: TEXT };
    const back = pageAsPrefab(page);
    expect(Object.keys(back)).toEqual(['root']);
    expect(Object.keys(back.root).sort()).toEqual(['children', 'id', 'reference']);
  });
});

describe('loaders', () => {
  it('a library\'s prefab: <base>prefabs/<namespace>/<name>.json, revalidated by ETag, its revision the digest', async () => {
    const body = JSON.stringify({ root: blogFrame(), fields: [{ node: 'header', setting: 'text', label: 'Header' }] });
    const calls: { url: string; ifNoneMatch: string | null }[] = [];
    const fakeFetch = ((url: string, init?: RequestInit) => {
      const ifNoneMatch = new Headers(init?.headers).get('If-None-Match');
      calls.push({ url, ifNoneMatch });
      if (url.includes('gone')) return Promise.resolve(new Response(null, { status: 404 }));
      if (ifNoneMatch === '"e1"') return Promise.resolve(new Response(null, { status: 304 }));
      return Promise.resolve(new Response(body, { headers: { ETag: '"e1"' } }));
    }) as unknown as typeof fetch;
    const loadPrefab = UnitLoaders.fromDistribution('https://cdn.example/platform/', fakeFetch);
    const first = await loadPrefab({ namespace: '@mosetta/editor', name: 'workbench' });
    expect(calls[0]).toEqual({ url: 'https://cdn.example/platform/prefabs/@mosetta/editor/workbench.json', ifNoneMatch: null });
    expect(first?.rev).toBe(textDigest(body));
    expect(first?.fields).toHaveLength(1);
    expect(await loadPrefab({ namespace: '@mosetta/editor', name: 'workbench' }), 'a 304 answers from memory').toBe(first);
    expect(await loadPrefab({ namespace: '@mosetta/editor', name: 'gone' })).toBeNull();
  });

  it('a library\'s prefab lies with its code: the base of the source holding its namespace', async () => {
    const asked: string[] = [];
    const fakeFetch = ((url: string) => {
      asked.push(url);
      return Promise.resolve(new Response(JSON.stringify({ root: blogFrame() })));
    }) as unknown as typeof fetch;
    const loadPrefab = UnitLoaders.fromDistribution((ns) => (ns === 'acme' ? 'https://code.example/projects/p1/shop/' : 'https://code.example/'), fakeFetch);
    await loadPrefab({ namespace: 'acme', name: 'blogFrame' });
    await loadPrefab({ namespace: '@mosetta/editor', name: 'workbench' });
    expect(asked).toEqual(['https://code.example/projects/p1/shop/prefabs/acme/blogFrame.json', 'https://code.example/prefabs/@mosetta/editor/workbench.json']);
  });

  it('the project\'s own prefab: its live revision from the content store, a tree like a page\'s', async () => {
    const store: Record<string, unknown> = {
      'prefabs/cta/prefab.json': { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } },
      'prefabs/cta/versions/2.json': { id: 'cta', reference: MAIN, children: [node('btn', BUTTON)], fields: [{ node: 'btn', setting: 'text', label: 'Text' }] },
      'prefabs/draftOnly/prefab.json': { scopeId: 'common', accessVersion: 1, live: null, versions: {} },
    };
    const get = (key: string) => Promise.resolve(store[key] ? new Response(JSON.stringify(store[key])) : new Response(null, { status: 404 }));
    const own = UnitLoaders.fromContent(get);
    const cta = await own('cta');
    expect(cta?.rev).toBe(2);
    expect(cta?.root.children.map((c) => c.id)).toEqual(['btn']);
    expect(cta?.fields).toEqual([{ node: 'btn', setting: 'text', label: 'Text' }]);
    expect(await own('draftOnly'), 'never published').toBeNull();
    expect(await own('nothing')).toBeNull();
  });
});

describe('CANONICAL_REFERENCE_RE', () => {
  it('rejects trailing dots in package names while accepting valid dotted packages', () => {
    expect(CANONICAL_REFERENCE_RE.test('pkg.@1.0.0/tile')).toBe(false);
    expect(CANONICAL_REFERENCE_RE.test('@acme/pkg.@1.0.0/tile')).toBe(false);
    expect(CANONICAL_REFERENCE_RE.test('foo.bar@1.0.0/tile')).toBe(true);
    expect(CANONICAL_REFERENCE_RE.test('@acme/ui.kit@1.0.0/forms/button')).toBe(true);
  });
});
