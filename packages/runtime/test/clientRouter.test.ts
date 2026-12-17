// The client router against a fake browser: a move fetches the document at the same
// address with the marker, readies the realm, writes history with its own mark, swaps the tree,
// sweeps the head and scrolls; what is not a document of this realm loads whole; a shallow move
// re-reads the route of the page it is on; Back is answered for the router's own entries and
// left alone between a shell's.
import { describe, expect, it, vi } from 'vitest';
import { ClientRouter, InertRouter, rerouteOf, RouterHeadSync } from '../src/client/router';
import type { IPageDocument, IRouterHost } from '../src/client/router';
import { DefaultPageManager } from '../src/client/pageManager';
import type { IHeadWriter } from '../src/client/headWriter';
import type { ITilesHolder } from '../src/client/tokens';

const ROOT = '@acme/app@0.0.1/main/component';
const addressing = { scheme: 'prefix' as const, languages: ['en', 'ru'], defaultLanguage: 'en' };

function docOf(pattern: string, path: string, extra: Partial<IPageDocument> = {}): IPageDocument {
  return {
    id: 'page',
    reference: ROOT,
    pattern,
    route: { pattern, params: {}, query: {}, lang: 'en', addressing, path, search: {} },
    hostBase: 'https://site.test/',
    settings: { versions: { shared: { react: { singleton: true } } } },
    meta: { title: `Title of ${path}`, description: `About ${path}` },
    head: [{ key: 'seo:canonical', tag: 'link', attributes: { rel: 'canonical', href: `https://site.test${path}` } }],
    children: [{ id: 'frame', reference: '@acme/app@0.0.1/frame/component', children: [] }],
    ...extra,
  };
}

interface IFakeBrowser {
  host: IRouterHost;
  calls: string[];
  entries: { state: unknown; url: string }[];
  at: number;
  documents: Map<string, IPageDocument | null>;
  pop(to: number): void;
  described: unknown[];
  scrolled: [number, number][];
}

function fakeBrowser(startUrl: string, documents: Map<string, IPageDocument | null>): IFakeBrowser {
  const origin = 'https://site.test';
  const popListeners = new Set<(state: unknown) => void>();
  const b: IFakeBrowser = {
    calls: [],
    entries: [{ state: null, url: startUrl }],
    at: 0,
    documents,
    described: [],
    scrolled: [],
    pop(to) {
      b.at = to;
      for (const l of popListeners) l(b.entries[b.at].state);
    },
    host: {
      href: () => origin + b.entries[b.at].url,
      origin: () => origin,
      pushState: (state, url) => {
        b.entries = b.entries.slice(0, b.at + 1);
        b.entries.push({ state, url });
        b.at = b.entries.length - 1;
        b.calls.push(`push ${url}`);
      },
      replaceState: (state, url) => {
        b.entries[b.at] = { state, url };
        b.calls.push(`replace ${url}`);
      },
      state: () => b.entries[b.at].state,
      back: () => b.pop(b.at - 1),
      onPopState: (listener) => {
        popListeners.add(listener);
        return () => popListeners.delete(listener);
      },
      fetchDocument: (url) => {
        b.calls.push(`fetch ${url.replace(origin, '')}`);
        return Promise.resolve(documents.get(url.replace(origin, '')) ?? null);
      },
      assign: (url) => {
        b.calls.push(`assign ${url.replace(origin, '')}`);
      },
      scrollTo: (x, y) => {
        b.scrolled.push([x, y]);
      },
      scrollPosition: () => ({ x: 0, y: 120 }),
      scrollToHash: () => false,
      describe: (words) => {
        b.described.push(words);
      },
    },
  };
  return b;
}

function fakeHead(initial: string[]): IHeadWriter & { keys: string[]; written: string[] } {
  const keys = [...initial];
  return {
    keys,
    written: [],
    addToHead(key) {
      if (!keys.includes(key)) keys.push(key);
      this.written.push(key);
    },
    removeFromHead(key) {
      const at = keys.indexOf(key);
      if (at >= 0) keys.splice(at, 1);
    },
    headKeys: () => [...keys],
  };
}

function setup(startPath = '/a') {
  const a = docOf('/a', '/a');
  const b = docOf('/b', '/b', { children: [{ id: 'frame', reference: '@acme/app@0.0.1/frame/component', children: [] }, { id: 'only-b', reference: '@acme/app@0.0.1/x/component', children: [] }] });
  const documents = new Map<string, IPageDocument | null>([['/b?__mosetta_doc=1', b], ['/a?__mosetta_doc=1', a]]);
  const browser = fakeBrowser(startPath, documents);
  const manager = new DefaultPageManager(a);
  const prepared: unknown[] = [];
  const holder: ITilesHolder = {
    getModule: () => ({ reference: '' }) as never,
    prepare: (tree) => {
      prepared.push(tree);
      return Promise.resolve();
    },
  };
  const head = fakeHead(['seo:canonical', 'seo:alternate:ru', 'styler:frame', 'styler:only-a', 'theme:only-a']);
  const router = new ClientRouter({ host: browser.host, manager, holder, head });
  const detach = router.attach(); // marks the entry the page was loaded on
  browser.calls.length = 0;
  return { a, b, browser, manager, prepared, head, router, detach, documents };
}

describe('client router: a move in place', () => {
  it('fetches the document at the address with the marker, readies the realm, writes history, swaps the tree, writes the head, scrolls', async () => {
    const { browser, manager, prepared, head, router, b } = setup();
    const pending: boolean[] = [];
    router.subscribe(() => pending.push(router.snapshot().pending));
    expect(await router.navigate('/b'), 'the router took the move').toBe(true);
    expect(browser.calls).toEqual(['fetch /b?__mosetta_doc=1', 'push /b']);
    expect(prepared, 'the realm was readied for the next tree before it rendered').toEqual([b]);
    expect(manager.getCurrentPage(), 'the tree is the fetched document').toBe(b);
    expect(browser.entries[1].state, 'the entry wears the router\'s mark').toMatchObject({ mosetta: { seq: 1 } });
    expect(pending, 'pending went up, then down').toEqual([true, false]);
    expect(router.snapshot().href).toBe('/b');
    // the head: words of the page, the protocol's tags upserted, stale node tags swept, the frame's kept
    expect(browser.described[0]).toMatchObject({ title: 'Title of /b', description: 'About /b', lang: 'en', rtl: false });
    expect(head.written).toEqual(['seo:canonical']);
    expect(head.keys.sort()).toEqual(['seo:canonical', 'styler:frame']);
    expect(browser.scrolled).toEqual([[0, 0]]);
  });

  it('resolves new variants on the target document request before preparing scripts and styles', async () => {
    const { browser, router, documents, manager, prepared, a, b } = setup();
    const shared = '@acme/geo:banner';
    const switchRef = '@acme/layout@1.2.3/choice';
    const local = ['@acme/experiments:hero', '@other/promo:hero'];
    const variants = { [shared]: 'A', [local[0]]: 'B', [local[1]]: 'A' };
    const catalog = { [switchRef + '/component']: { variantSlotSwitch: { settingKey: 'key' } } };
    const children = Object.keys(variants).map((key, index) => ({
      id: String(index), reference: switchRef, settings: { key },
      children: ['A', 'B'].map((slot) => ({ id: index + slot, reference: '@acme/layout@1.2.3/' + slot, slot, children: [] })),
    }));
    manager.setCurrentPage({ ...a, variants: { [shared]: 'A' } } as IPageDocument);
    documents.set('/b?__mosetta_doc=1', { ...b, children, catalog, variants });
    expect(browser.calls).toEqual([]);
    await router.navigate('/b');
    expect(browser.calls).toEqual(['fetch /b?__mosetta_doc=1', 'push /b']);
    const next = manager.getCurrentPage() as IPageDocument;
    expect(prepared).toEqual([next]);
    expect(next.children.map((child) => child.children.map((c) => c.id))).toEqual([['0A'], ['1B'], ['2A']]);
    expect(next.variants).toEqual(variants);
    expect(children[0].children).toHaveLength(2);
    await router.navigate('/a');
    await router.navigate('/b');
    expect(browser.calls.filter((call) => call.startsWith('fetch'))).toEqual([
      'fetch /b?__mosetta_doc=1', 'fetch /a?__mosetta_doc=1', 'fetch /b?__mosetta_doc=1',
    ]);
  });

  it('never applies a shallow route update when a QA override changes or is removed', async () => {
    const { browser, router, documents, manager, a } = setup();
    const qa = { ...a, route: { ...a.route!, search: { __exp: 'hero=B' } }, variants: { '@acme/test:hero': 'B' } };
    documents.set('/a?__exp=hero%3DB&__mosetta_doc=1', qa);
    expect(await router.navigate('/a?__exp=hero=B', { shallow: true })).toBe(false);
    await router.navigate('/a?__exp=hero=B');
    expect(manager.getCurrentPage()).toBe(qa);
    browser.pop(0);
    await vi.waitFor(() => expect(manager.getCurrentPage()).toBe(a));
    expect(browser.calls.at(-1)).toBe('fetch /a?__mosetta_doc=1');
  });

  it('a tab looking at the site with draft blocks keeps its look as it moves', async () => {
    const { browser, router, documents, b } = setup('/a?previewOverride=acme.card%3A3');
    documents.set('/b?previewOverride=acme.card%3A3&__mosetta_doc=1', b);
    expect(await router.navigate('/b')).toBe(true);
    expect(browser.calls).toEqual(['fetch /b?previewOverride=acme.card%3A3&__mosetta_doc=1', 'push /b?previewOverride=acme.card%3A3']);
    // a link that names a look of its own is followed as it is
    documents.set('/a?previewOverride=acme%3A4&__mosetta_doc=1', b);
    await router.navigate('/a?previewOverride=acme%3A4');
    expect(browser.calls.at(-1)).toBe('push /a?previewOverride=acme%3A4');
  });

  it('is not the router\'s when the address is of another origin', async () => {
    const { browser, router } = setup();
    expect(await router.navigate('https://elsewhere.test/x')).toBe(false);
    expect(browser.calls).toEqual([]);
  });

  it('loads the address whole when there is no document there, or one of another realm', async () => {
    const { browser, router, documents, manager, a } = setup();
    documents.set('/gone?__mosetta_doc=1', null);
    expect(await router.navigate('/gone'), 'taken: the router started the load itself').toBe(true);
    expect(browser.calls.at(-1)).toBe('assign /gone');
    documents.set('/other?__mosetta_doc=1', docOf('/other', '/other', { reference: '@acme/app@0.0.1/otherRoot/component' }));
    await router.navigate('/other');
    expect(browser.calls.at(-1), 'another root module: a whole load').toBe('assign /other');
    documents.set('/far?__mosetta_doc=1', docOf('/far', '/far', { hostBase: 'https://cdn.elsewhere.test/' }));
    await router.navigate('/far');
    expect(browser.calls.at(-1), 'another host base: a whole load').toBe('assign /far');
    expect(manager.getCurrentPage(), 'the tree never moved').toBe(a);
    expect(router.snapshot().pending).toBe(false);
  });

  it('falls back to full navigation when fetchDocument or prepare rejects', async () => {
    const { browser, router, manager, a } = setup();
    browser.host.fetchDocument = () => Promise.reject(new Error('network down'));
    expect(await router.navigate('/b')).toBe(true);
    expect(browser.calls.at(-1)).toBe('assign /b');
    expect(manager.getCurrentPage()).toBe(a);

    const b = docOf('/b', '/b');
    const browser2 = fakeBrowser('/a', new Map([['/b?__mosetta_doc=1', b]]));
    const manager2 = new DefaultPageManager(a);
    const failingHolder: ITilesHolder = {
      getModule: () => ({ reference: '' }) as never,
      prepare: () => Promise.reject(new Error('prepare failed')),
    };
    const router2 = new ClientRouter(browser2.host, manager2, failingHolder, fakeHead([]));
    expect(await router2.navigate('/b')).toBe(true);
    expect(browser2.calls.at(-1)).toBe('assign /b');
    expect(manager2.getCurrentPage()).toBe(a);
  });

  it('the later of two moves wins; the earlier one changes nothing', async () => {
    const { browser, router, manager, documents, b } = setup();
    let releaseC!: (doc: IPageDocument | null) => void;
    const c = docOf('/c', '/c');
    const slow = new Promise<IPageDocument | null>((resolve) => {
      releaseC = resolve;
    });
    browser.host.fetchDocument = (url) => (url.includes('/c?') ? slow : Promise.resolve(documents.get(url.replace('https://site.test', '')) ?? null));
    const first = router.navigate('/c');
    const second = router.navigate('/b');
    await second;
    expect(manager.getCurrentPage()).toBe(b);
    releaseC(c);
    await first;
    expect(manager.getCurrentPage(), 'the slow earlier move did not overwrite the later one').toBe(b);
    expect(browser.entries.map((e) => e.url)).toEqual(['/a', '/b']);
  });

  it('a document mounted by hand names no host base: the next page\'s is no reason for a whole load', async () => {
    const { browser, router, manager, documents } = setup();
    manager.setCurrentPage(docOf('/a', '/a', { hostBase: undefined }));
    const b = documents.get('/b?__mosetta_doc=1')!;
    await router.navigate('/b');
    expect(manager.getCurrentPage()).toBe(b);
    expect(browser.calls.at(-1)).toBe('push /b');
  });

  it('replace: the same move without a new entry', async () => {
    const { browser, router } = setup();
    await router.navigate('/b', { replace: true });
    expect(browser.calls).toEqual(['fetch /b?__mosetta_doc=1', 'replace /b']);
    expect(browser.entries.map((e) => e.url)).toEqual(['/b']);
  });
});

describe('client router: shallow moves re-read the route of the page it is on', () => {
  it('a new address of the same page: no fetch, the route follows the address', async () => {
    const documents = new Map<string, IPageDocument | null>();
    const page = docOf('/blog/{slug}', '/blog/one');
    const browser = fakeBrowser('/blog/one', documents);
    const manager = new DefaultPageManager(page);
    const router = new ClientRouter(browser.host, manager, { getModule: () => ({ reference: '' }) as never }, fakeHead([]));
    expect(await router.navigate('/blog/two?tab=2', { shallow: true })).toBe(true);
    expect(browser.calls).toEqual(['push /blog/two?tab=2']);
    const route = manager.getCurrentPage().route!;
    expect(route.params).toEqual({ slug: 'two' });
    expect(route.path).toBe('/blog/two');
    expect(route.search).toEqual({ tab: '2' });
    expect(manager.getCurrentPage().children, 'the tree itself is untouched').toBe(page.children);
  });

  it('refuses an address of another page, or of another language', async () => {
    const page = docOf('/blog/{slug}', '/blog/one');
    const browser = fakeBrowser('/blog/one', new Map());
    const router = new ClientRouter(browser.host, new DefaultPageManager(page), { getModule: () => ({ reference: '' }) as never }, fakeHead([]));
    expect(await router.navigate('/about', { shallow: true })).toBe(false);
    expect(await router.navigate('/ru/blog/one', { shallow: true }), 'another language is another document').toBe(false);
    expect(browser.calls).toEqual([]);
  });

  it('rerouteOf: the marker never lands in the search', () => {
    const page = docOf('/x', '/x');
    expect(rerouteOf(page, new URL('https://site.test/x?__mosetta_doc=1&q=1'))?.search).toEqual({ q: '1' });
  });
});

describe('client router: Back and forward', () => {
  it('onto its own entry of another page: the document is fetched, no history is written, the scroll comes back', async () => {
    const { browser, router, manager, a, b } = setup();
    await router.navigate('/b');
    browser.calls.length = 0;
    browser.pop(0); // Back to /a — an entry the router left (its scroll was remembered on leaving)
    await vi.waitFor(() => expect(manager.getCurrentPage()).toBe(a));
    expect(browser.calls).toEqual(['fetch /a?__mosetta_doc=1']);
    expect(browser.entries.map((e) => e.url), 'history untouched by the pop').toEqual(['/a', '/b']);
    browser.calls.length = 0;
    browser.pop(1); // forward to /b: the router's own entry, with the scroll it remembered
    await vi.waitFor(() => expect(manager.getCurrentPage()).toBe(b));
    expect(browser.scrolled.at(-1), 'the position kept in the entry').toEqual([0, 120]);
  });

  it('onto an address of the same page: the route is re-read, nothing is fetched', async () => {
    const page = docOf('/blog/{slug}', '/blog/one');
    const browser = fakeBrowser('/blog/one', new Map());
    const manager = new DefaultPageManager(page);
    const router = new ClientRouter(browser.host, manager, { getModule: () => ({ reference: '' }) as never }, fakeHead([]));
    router.attach();
    await router.navigate('/blog/two', { shallow: true });
    browser.calls.length = 0;
    browser.pop(0);
    expect(manager.getCurrentPage().route!.params).toEqual({ slug: 'one' });
    expect(browser.calls).toEqual([]);
  });

  it('a catch-all page does not claim the way back to another page: the entry says which page it was', async () => {
    const documents = new Map<string, IPageDocument | null>();
    const home = docOf('/wb/{...rest}', '/wb');
    const editor = docOf('/wb/{kind}/{name}', '/wb/pages/x', { children: [{ id: 'editor', reference: '@acme/app@0.0.1/editor/component', children: [] }] });
    documents.set('/wb/pages/x?__mosetta_doc=1', editor);
    documents.set('/wb?__mosetta_doc=1', home);
    const browser = fakeBrowser('/wb', documents);
    const manager = new DefaultPageManager(home);
    const router = new ClientRouter(browser.host, manager, { getModule: () => ({ reference: '' }) as never, prepare: () => Promise.resolve() }, fakeHead([]));
    router.attach();
    await router.navigate('/wb/pages/x');
    expect(manager.getCurrentPage()).toBe(editor);
    await router.navigate('/wb');
    expect(manager.getCurrentPage()).toBe(home);
    browser.calls.length = 0;
    browser.pop(1); // Back to the editor's address: Home's pattern matches it, but the entry was the editor's
    await vi.waitFor(() => expect(manager.getCurrentPage()).toBe(editor));
    expect(browser.calls).toEqual(['fetch /wb/pages/x?__mosetta_doc=1']);
  });

  it('between entries it did not make, it stays out of the way (a shell with history of its own)', () => {
    const { browser, router, manager, a } = setup();
    browser.host.pushState(null, '/a?view=list'); // someone else's entries
    browser.host.pushState(null, '/a?view=grid');
    browser.calls.length = 0;
    browser.pop(1);
    expect(browser.calls).toEqual([]);
    expect(manager.getCurrentPage()).toBe(a);
    expect(router.snapshot().href).toBe('/a');
  });

  it('the entry the page was loaded on is marked at attach, its address kept', () => {
    const browser = fakeBrowser('/a?x=1', new Map());
    const router = new ClientRouter(browser.host, new DefaultPageManager(docOf('/a', '/a')), { getModule: () => ({ reference: '' }) as never }, fakeHead([]));
    router.attach();
    expect(browser.calls).toEqual(['replace /a?x=1']);
    expect(browser.entries[0].state).toMatchObject({ mosetta: { pattern: '/a' } });
  });
});

describe('InertRouter and RouterHeadSync', () => {
  it('InertRouter reports inactive and refuses navigations', async () => {
    const inert = new InertRouter();
    expect(inert.active).toBe(false);
    expect(await inert.navigate('/a')).toBe(false);
    expect(inert.snapshot()).toEqual({ pending: false, href: '' });
    expect(inert.subscribe(() => {})).toBeTypeOf('function');
    expect(inert.attach()).toBeTypeOf('function');
  });

  it('RouterHeadSync updates document description and sweeps stale SEO and node-keyed head tags', () => {
    const browser = fakeBrowser('/a', new Map());
    const head = fakeHead(['seo:canonical', 'seo:old', 'styler:kept', 'theme:gone', 'custom:keep']);
    const sync = new RouterHeadSync(browser.host, head);
    sync.sync(docOf('/ar', '/ar', {
      route: { pattern: '/ar', params: {}, query: {}, lang: 'ar', addressing, path: '/ar', search: {} },
      children: [{ id: 'kept', reference: 'a@1.0.0/b/component', children: [] }],
    }));
    expect(browser.described[0]).toMatchObject({ lang: 'ar', rtl: true });
    expect(head.keys.sort()).toEqual(['custom:keep', 'seo:canonical', 'styler:kept']);
  });
});
