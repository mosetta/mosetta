import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiService, SingleDiToken } from '@mosetta/di';
import { NOOP_TELEMETRY } from '@mosetta/telemetry-core';
import {
  bootPageLoader,
  installLoaderFromPage,
  RuntimeError,
  start,
} from '../src/bootstrap';
import { createAppContainer, MODULES_HOLDER_GLOBAL } from '../src/client/appContainer';
import {
  DomHeadWriter,
  HEAD_KEY_ATTRIBUTE,
  HEAD_WRITER_TOKEN,
  NullHeadWriter,
} from '../src/client/headWriter';
import type { ISsrRenderChannel } from '../src/client/headWriter';
import { browserRouterHost } from '../src/client/routerHost';
import { ClientRouter, InertRouter, ROUTER_TOKEN } from '../src/client/router';
import {
  FULL_APP_PREVIEW,
  PARENT_DI_TOKEN,
  PREVIEW_TYPE_TOKEN,
  SSR_RENDER_CHANNEL_TOKEN,
  TELEMETRY_TOKEN,
  TILES_HOLDER_TOKEN,
} from '../src/client/tokens';
import type { ITilesHolder } from '../src/client/tokens';
import { FACTORY_REGISTRY_GLOBAL, LOADER_GLOBAL } from '../src/loader.js';

interface IFakeElement {
  tagName: string;
  attributes: Map<string, string>;
  innerHTML: string;
  textContent: string;
  name: string;
  content: string;
  rel: string;
  href: string;
  src: string;
  async: boolean;
  sheet: unknown;
  parent: IFakeElement | null;
  children: IFakeElement[];
  listeners: Map<string, Set<(ev?: unknown) => void>>;
  scrolledIntoView: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  appendChild(child: IFakeElement): IFakeElement;
  replaceWith(next: IFakeElement): void;
  remove(): void;
  addEventListener(type: string, fn: (ev?: unknown) => void): void;
  removeEventListener(type: string, fn: (ev?: unknown) => void): void;
  scrollIntoView(): void;
  querySelector<T = IFakeElement>(selector: string): T | null;
  querySelectorAll(selector: string): IFakeElement[];
}

function createFakeElement(tagName: string): IFakeElement {
  const el: IFakeElement = {
    tagName: tagName.toUpperCase(),
    attributes: new Map(),
    innerHTML: '',
    textContent: '',
    name: '',
    content: '',
    rel: '',
    href: '',
    src: '',
    async: false,
    sheet: null,
    parent: null,
    children: [],
    listeners: new Map(),
    scrolledIntoView: false,
    setAttribute(name, value) {
      el.attributes.set(name, value);
    },
    getAttribute(name) {
      return el.attributes.get(name) ?? null;
    },
    removeAttribute(name) {
      el.attributes.delete(name);
    },
    appendChild(child) {
      child.parent = el;
      el.children.push(child);
      if (child.tagName === 'LINK' && child.rel === 'stylesheet') {
        queueMicrotask(() => {
          for (const fn of child.listeners.get('load') ?? []) fn();
        });
      }
      return child;
    },
    replaceWith(next) {
      if (!el.parent) return;
      const idx = el.parent.children.indexOf(el);
      if (idx >= 0) {
        next.parent = el.parent;
        el.parent.children[idx] = next;
        el.parent = null;
      }
    },
    remove() {
      if (!el.parent) return;
      const idx = el.parent.children.indexOf(el);
      if (idx >= 0) el.parent.children.splice(idx, 1);
      el.parent = null;
    },
    addEventListener(type, fn) {
      let set = el.listeners.get(type);
      if (!set) {
        set = new Set();
        el.listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      el.listeners.get(type)?.delete(fn);
    },
    scrollIntoView() {
      el.scrolledIntoView = true;
    },
    querySelector<T = IFakeElement>(selector: string): T | null {
      return (el.querySelectorAll(selector)[0] as unknown as T) ?? null;
    },
    querySelectorAll(selector: string): IFakeElement[] {
      if (selector === `[${HEAD_KEY_ATTRIBUTE}]`) {
        return el.children.filter((c) => c.attributes.has(HEAD_KEY_ATTRIBUTE));
      }
      if (selector === 'meta[name="description"]') {
        return el.children.filter((c) => c.tagName === 'META' && c.name === 'description');
      }
      return [];
    },
  };
  return el;
}

function createFakeDom(options: { readyState?: string; scripts?: IFakeElement[] } = {}) {
  const head = createFakeElement('head');
  const documentElement = createFakeElement('html') as IFakeElement & { lang: string; dir: string };
  documentElement.lang = '';
  documentElement.dir = '';
  const byId = new Map<string, IFakeElement>();
  const docListeners = new Map<string, Set<() => void>>();

  const doc = {
    title: '',
    readyState: options.readyState ?? 'complete',
    head,
    documentElement,
    createElement: (tag: string) => createFakeElement(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: (selector: string) => {
      if (selector === 'script[type="mosetta-module"]') return options.scripts ?? [];
      return head.querySelectorAll(selector);
    },
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    dispatchDomContentLoaded() {
      doc.readyState = 'interactive';
      for (const fn of docListeners.get('DOMContentLoaded') ?? []) fn();
    },
    setElement(id: string, el: IFakeElement) {
      byId.set(id, el);
    },
  };
  return doc;
}

function resetBootGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__mosettaModules__;
  delete g.__mosettaPageBoot__;
  delete g.__mosettaStarted__;
  delete g[LOADER_GLOBAL];
  delete g[FACTORY_REGISTRY_GLOBAL];
  delete g.__mosettaTelemetry__;
  delete g.__mosettaTraceId__;
  delete g.document;
  delete g.window;
  delete g.location;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetBootGlobals();
});

describe('headWriter', () => {
  it('NullHeadWriter drops writes and DomHeadWriter is safe without document', () => {
    const nullWriter = new NullHeadWriter();
    expect(() => nullWriter.addToHead()).not.toThrow();

    const domWriter = new DomHeadWriter();
    expect(() => domWriter.addToHead('k', 'meta', { name: 'a' })).not.toThrow();
    expect(() => domWriter.removeFromHead('k')).not.toThrow();
    expect(domWriter.headKeys()).toEqual([]);
  });

  it('DomHeadWriter upserts, lists, replaces, and removes head tags', () => {
    const doc = createFakeDom();
    vi.stubGlobal('document', doc);

    const writer = new DomHeadWriter();
    writer.addToHead('seo:title', 'meta', { name: 'og:title', content: 'First' });
    writer.addToHead('style:1', 'style', { type: 'text/css' }, 'body { color: red; }');

    expect(writer.headKeys()).toEqual(['seo:title', 'style:1']);
    expect(doc.head.children).toHaveLength(2);
    expect(doc.head.children[1].innerHTML).toBe('body { color: red; }');

    // Upsert replaces existing element in place without duplicating
    writer.addToHead('seo:title', 'meta', { name: 'og:title', content: 'Second' });
    expect(writer.headKeys()).toEqual(['seo:title', 'style:1']);
    expect(doc.head.children).toHaveLength(2);
    expect(doc.head.children[0].getAttribute('content')).toBe('Second');

    writer.removeFromHead('seo:title');
    writer.removeFromHead('nonexistent');
    expect(writer.headKeys()).toEqual(['style:1']);
  });
});

describe('browserRouterHost', () => {
  it('delegates navigation, popstate, scroll, hash lookup, document description, and JSON fetch to browser globals', async () => {
    const doc = createFakeDom();
    const anchor = createFakeElement('div');
    doc.setElement('section 1', anchor);

    const popListeners = new Set<(ev: { state: unknown }) => void>();
    const assigned: string[] = [];
    const scrolled: Array<[number, number]> = [];
    let historyState: unknown = { initial: true };
    const pushed: Array<[unknown, string]> = [];
    const replaced: Array<[unknown, string]> = [];
    let backCalls = 0;

    const fakeWin = {
      location: {
        href: 'https://site.test/start',
        origin: 'https://site.test',
        assign: (url: string) => assigned.push(url),
      },
      history: {
        get state() {
          return historyState;
        },
        pushState: (state: unknown, _title: string, url: string) => {
          historyState = state;
          pushed.push([state, url]);
        },
        replaceState: (state: unknown, _title: string, url: string) => {
          historyState = state;
          replaced.push([state, url]);
        },
        back: () => {
          backCalls += 1;
        },
      },
      scrollX: 10,
      scrollY: 250,
      scrollTo: (x: number, y: number) => scrolled.push([x, y]),
      addEventListener: (type: string, fn: (ev: { state: unknown }) => void) => {
        if (type === 'popstate') popListeners.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: { state: unknown }) => void) => {
        if (type === 'popstate') popListeners.delete(fn);
      },
    };

    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', fakeWin);

    const host = browserRouterHost();
    expect(host.href()).toBe('https://site.test/start');
    expect(host.origin()).toBe('https://site.test');
    expect(host.state()).toEqual({ initial: true });
    expect(host.scrollPosition()).toEqual({ x: 10, y: 250 });

    host.pushState({ page: 2 }, '/p2');
    host.replaceState({ page: 3 }, '/p3');
    host.back();
    host.assign('/full');
    host.scrollTo(0, 42);
    expect(pushed).toEqual([[{ page: 2 }, '/p2']]);
    expect(replaced).toEqual([[{ page: 3 }, '/p3']]);
    expect(backCalls).toBe(1);
    expect(assigned).toEqual(['/full']);
    expect(scrolled).toEqual([[0, 42]]);

    const received: unknown[] = [];
    const unsub = host.onPopState((state) => received.push(state));
    for (const fn of popListeners) fn({ state: { fromPop: true } });
    unsub();
    for (const fn of popListeners) fn({ state: { ignored: true } });
    expect(received).toEqual([{ fromPop: true }]);

    // Hash scrolling
    expect(host.scrollToHash('')).toBe(false);
    expect(host.scrollToHash('#missing')).toBe(false);
    expect(host.scrollToHash('#section%201')).toBe(true);
    expect(anchor.scrolledIntoView).toBe(true);

    // Document description (create, update, RTL, then clear description & LTR)
    host.describe({ title: 'Hello', description: 'Desc 1', lang: 'ar', rtl: true });
    expect(doc.title).toBe('Hello');
    expect(doc.documentElement.lang).toBe('ar');
    expect(doc.documentElement.dir).toBe('rtl');
    expect(doc.head.querySelector('meta[name="description"]')?.content).toBe('Desc 1');

    host.describe({ title: 'Next', description: 'Desc 2', lang: 'en', rtl: false });
    expect(doc.head.querySelector('meta[name="description"]')?.content).toBe('Desc 2');
    expect(doc.documentElement.attributes.has('dir')).toBe(false);

    host.describe({ rtl: false });
    expect(doc.head.querySelector('meta[name="description"]')).toBeNull();

    // fetchDocument: JSON success, non-JSON, and HTTP error
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'p1', reference: 'r' }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }))
      .mockResolvedValueOnce(new Response('<html>not json</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }))
      .mockResolvedValueOnce(new Response('not found', {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }));

    expect(await host.fetchDocument('https://site.test/a')).toEqual({ id: 'p1', reference: 'r' });
    expect(await host.fetchDocument('https://site.test/b')).toBeNull();
    expect(await host.fetchDocument('https://site.test/c')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

describe('createAppContainer', () => {
  const baseNode = { id: 'root', reference: '@acme/app@1.0.0/main/component', children: [] };

  it('wires SSR / preview / nested containers with InertRouter, NOOP_TELEMETRY, and preview services', () => {
    const holder: ITilesHolder = { getModule: () => undefined, loadModule: () => Promise.resolve({ reference: '' }) };
    (globalThis as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = holder;

    const ssrChannel: ISsrRenderChannel = {
      addToHead: vi.fn(),
      beginAction: vi.fn(),
      completeAction: vi.fn(),
    };
    const parentDi = createAppContainer({ moduleTreeNode: baseNode, ssrChannel });
    expect(parentDi.getByToken(HEAD_WRITER_TOKEN)).toBe(ssrChannel);
    expect(parentDi.getByToken(SSR_RENDER_CHANNEL_TOKEN)).toBe(ssrChannel);
    expect(parentDi.getByToken(ROUTER_TOKEN)).toBeInstanceOf(InertRouter);
    expect(parentDi.getByToken(TELEMETRY_TOKEN)).toBe(NOOP_TELEMETRY);
    expect(parentDi.getByToken(PREVIEW_TYPE_TOKEN)).toBeNull();

    const customToken = new SingleDiToken<PreviewSvc>('@mosetta/runtime/custom-preview-svc');
    @DiService(customToken)
    class PreviewSvc {
      readonly tag = 'preview-service';
    }
    const customHead = new NullHeadWriter();
    const childDi = createAppContainer({
      moduleTreeNode: baseNode,
      parentDi,
      headWriter: customHead,
      preview: {
        type: 'tile',
        services: [PreviewSvc],
      } as never,
    });
    expect(childDi.getByToken(HEAD_WRITER_TOKEN)).toBe(customHead);
    expect(childDi.getByToken(PARENT_DI_TOKEN)).toBe(parentDi);
    expect(childDi.getByToken(PREVIEW_TYPE_TOKEN)).toBe('tile');
    expect(childDi.getByToken(customToken)).toBeInstanceOf(PreviewSvc);
  });

  it('activates ClientRouter and ClientTelemetry on own browser boot, and degrades on realm preview or malformed telemetry', () => {
    const doc = createFakeDom();
    const fakeWin: Record<string, unknown> = {
      location: { href: 'https://site.test/', origin: 'https://site.test', assign: vi.fn() },
      history: { state: null, pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn() },
      scrollX: 0,
      scrollY: 0,
      scrollTo: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', fakeWin);

    const holderWithPrepare: ITilesHolder = {
      getModule: () => undefined,
      loadModule: () => Promise.resolve({ reference: '' }),
      prepare: () => Promise.resolve(),
    };
    (globalThis as Record<string, unknown>)[MODULES_HOLDER_GLOBAL] = holderWithPrepare;

    // Telemetry from envelope
    const nodeWithTel = {
      ...baseNode,
      telemetry: { ingestUrl: 'https://tel.test/ingest', traceId: 'trace-1', siteId: 'site-1', projectId: 'p1', sampling: 1 },
    };
    const di1 = createAppContainer({ moduleTreeNode: nodeWithTel });
    expect(di1.getByToken(ROUTER_TOKEN)).toBeInstanceOf(ClientRouter);
    expect(di1.getByToken(TELEMETRY_TOKEN)).not.toBe(NOOP_TELEMETRY);
    const firstClient = (globalThis as Record<string, unknown>).__mosettaTelemetry__;

    // Same traceId reuses existing ClientTelemetry instance (StrictMode purity)
    const di2 = createAppContainer({ moduleTreeNode: nodeWithTel });
    expect((globalThis as Record<string, unknown>).__mosettaTelemetry__).toBe(firstClient);
    expect(di2.getByToken(TILES_HOLDER_TOKEN)).toBe(holderWithPrepare);

    // Telemetry from #mosettaTelemetry script tag (malformed JSON degrades to NOOP)
    const telEl = createFakeElement('script');
    telEl.textContent = '{bad-json';
    doc.setElement('mosettaTelemetry', telEl);
    const diBad = createAppContainer({ moduleTreeNode: baseNode });
    expect(diBad.getByToken(TELEMETRY_TOKEN)).toBe(NOOP_TELEMETRY);

    // Valid script tag with new traceId replaces ClientTelemetry
    telEl.textContent = JSON.stringify({ ingestUrl: 'https://tel.test/ingest', traceId: 'trace-2', siteId: 'site-1' });
    const diGood = createAppContainer({ moduleTreeNode: baseNode });
    expect(diGood.getByToken(TELEMETRY_TOKEN)).not.toBe(NOOP_TELEMETRY);
    expect((globalThis as Record<string, unknown>).__mosettaTraceId__).toBe('trace-2');

    // Realm preview disables ownBoot router & telemetry and sets FULL_APP_PREVIEW
    fakeWin.__mosettaPreview = true;
    const diPreview = createAppContainer({ moduleTreeNode: baseNode });
    expect(diPreview.getByToken(PREVIEW_TYPE_TOKEN)).toBe(FULL_APP_PREVIEW);
    expect(diPreview.getByToken(ROUTER_TOKEN)).toBeInstanceOf(InertRouter);
    expect(diPreview.getByToken(TELEMETRY_TOKEN)).toBe(NOOP_TELEMETRY);
  });
});

describe('bootstrap (installLoaderFromPage, bootPageLoader, start)', () => {
  it('throws RuntimeError when #pageContent is missing and caches idempotently once present', () => {
    const doc = createFakeDom();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('location', { href: 'https://site.test/sub/page' });

    expect(() => installLoaderFromPage()).toThrow(RuntimeError);

    const pageEl = createFakeElement('script');
    pageEl.textContent = JSON.stringify({
      reference: '@acme/app@1.0.0/main/component',
      providers: { kit: 'https://kit.test' },
      catalog: {
        '@acme/app@1.0.0/main/component': { id: '@acme/app@1.0.0/main/component' },
      },
    });
    doc.setElement('pageContent', pageEl);

    const ctx1 = installLoaderFromPage();
    const ctx2 = bootPageLoader();
    expect(ctx2).toBe(ctx1);
    expect(ctx1.base).toBe('https://site.test/sub/');
    expect(ctx1.sources.kit).toBe('https://kit.test/');
    expect((globalThis as Record<string, unknown>)[LOADER_GLOBAL]).toBe(ctx1.moduleLoader);
  });

  it('boots page, preloads eager tiles, lazily loads tiles with telemetry, and waits for DOMContentLoaded', async () => {
    const rootRef = '@acme/app@1.0.0/main/component';
    const lazyRef = '@acme/app@1.0.0/lazy/component';
    const failRef = '@acme/app@1.0.0/broken/component';
    const fallbackRef = '@acme/app@1.0.0/fallback/component';

    const doc = createFakeDom({ readyState: 'loading' });
    const pageEl = createFakeElement('script');
    pageEl.textContent = JSON.stringify({
      hostBase: 'https://cdn.test/dist',
      reference: rootRef,
      fallback: fallbackRef,
      children: [{ reference: lazyRef, lazy: true }],
      catalog: {
        [rootRef]: { id: rootRef, assets: ['main.styles.css'] },
        [fallbackRef]: { id: fallbackRef },
        [lazyRef]: { id: lazyRef },
        [failRef]: { id: failRef },
      },
    });
    doc.setElement('pageContent', pageEl);
    const rootEl = createFakeElement('div');
    doc.setElement('root', rootEl);

    vi.stubGlobal('document', doc);
    vi.stubGlobal('location', { href: 'https://site.test/' });

    const rootComp = { Component: () => null };
    const lazyComp = { Component: () => 'lazy' };
    const registry: Record<string, unknown> = {
      [rootRef]: [
        (_req: unknown, exports: Record<string, unknown>) => {
          exports.__esModule = true;
          exports.default = rootComp;
        },
        [],
      ],
      [fallbackRef]: [
        (_req: unknown, exports: Record<string, unknown>) => {
          exports.__esModule = true;
          exports.default = { fallback: true };
        },
        [],
      ],
      [lazyRef]: [
        (_req: unknown, exports: Record<string, unknown>) => {
          exports.__esModule = true;
          exports.default = lazyComp;
        },
        [],
      ],
      [failRef]: [
        () => {
          throw new Error('broken tile factory');
        },
        [],
      ],
    };
    (globalThis as Record<string, unknown>)[FACTORY_REGISTRY_GLOBAL] = registry;

    const telEvents: unknown[] = [];
    const telErrors: unknown[] = [];
    (globalThis as Record<string, unknown>).__mosettaTelemetry__ = {
      handle: {
        event: (name: string, attrs: unknown) => telEvents.push([name, attrs]),
        error: (err: unknown, attrs: unknown, name: string) => telErrors.push([name, attrs, (err as Error).message]),
      },
    };

    const bootPromise = start();
    // Idempotent second call returns the same promise
    expect(start()).toBe(bootPromise);

    // Release DOMContentLoaded so waitForRootElement resolves
    await new Promise((r) => setTimeout(r, 15));
    doc.dispatchDomContentLoaded();

    const result = await bootPromise;
    expect(result).not.toBeNull();
    expect(result!.rootEl).toBe(rootEl);
    expect(rootEl.getAttribute('data-modules-holder')).toBe('__mosettaModules__');
    expect(result!.holder.getModule(rootRef)?.module).toBe(rootComp);
    expect(result!.holder.getModule(fallbackRef)?.module).toEqual({ fallback: true });
    // Lazy tile is not handed over yet
    expect(result!.holder.getModule(lazyRef)).toBeUndefined();

    // Concurrent loadModule calls deduplicate and report lazy.loaded telemetry
    const [l1, l2] = await Promise.all([
      result!.holder.loadModule(lazyRef),
      result!.holder.loadModule(lazyRef),
    ]);
    expect(l1).toBe(l2);
    expect(l1.module).toBe(lazyComp);
    expect(telEvents).toEqual([['lazy.loaded', { ref: lazyRef }]]);

    // Subsequent loadModule returns cached ready tile immediately
    expect(await result!.holder.loadModule(lazyRef)).toBe(l1);

    // Failed lazy tile reports lazy.failed telemetry
    const failed = await result!.holder.loadModule(failRef);
    expect(failed.error).toBeInstanceOf(Error);
    expect(telErrors).toEqual([['lazy.failed', { ref: failRef }, 'broken tile factory']]);
  });

  it('reports fatal errors and returns null when root module fails or #root is missing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Case 1: root module throws
    const doc1 = createFakeDom();
    const rootRef = '@acme/app@1.0.0/broken/component';
    const pageEl1 = createFakeElement('script');
    pageEl1.textContent = JSON.stringify({ reference: rootRef, catalog: { [rootRef]: { id: rootRef } } });
    const rootEl1 = createFakeElement('div');
    doc1.setElement('pageContent', pageEl1);
    doc1.setElement('root', rootEl1);
    vi.stubGlobal('document', doc1);
    vi.stubGlobal('location', { href: 'https://site.test/' });
    (globalThis as Record<string, unknown>)[FACTORY_REGISTRY_GLOBAL] = {
      [rootRef]: [
        () => {
          throw new Error('boom');
        },
        [],
      ],
    };

    expect(await start()).toBeNull();
    expect(rootEl1.textContent).toContain('[mosetta] runtime failed:');
    expect(errSpy).toHaveBeenCalled();

    // Case 2: #root element missing
    resetBootGlobals();
    const doc2 = createFakeDom();
    const okRef = '@acme/app@1.0.0/ok/component';
    const pageEl2 = createFakeElement('script');
    pageEl2.textContent = JSON.stringify({ reference: okRef, catalog: { [okRef]: { id: okRef } } });
    doc2.setElement('pageContent', pageEl2);
    vi.stubGlobal('document', doc2);
    vi.stubGlobal('location', { href: 'https://site.test/' });
    (globalThis as Record<string, unknown>)[FACTORY_REGISTRY_GLOBAL] = {
      [okRef]: [
        (_r: unknown, exp: Record<string, unknown>) => {
          exp.__esModule = true;
          exp.default = { ok: true };
        },
        [],
      ],
    };

    expect(await start()).toBeNull();
  });

  it('loads dynamically discovered non-platform tiles and skips .css.json fetches in real start() bootstrap', async () => {
    const platformBase = 'https://code.mosetta.link/projects/platform/';
    const docsBase = 'https://code.mosetta.link/projects/docs/';
    const rootRef = '@mosetta/editor@0.0.107/page/component';
    const cardRef = '@mosetta/docs@0.0.20/cardGrid';
    const cardId = '@mosetta/docs@0.0.20/cardGrid/component';
    const baseCss = 'deps/@mosetta/ui@0.0.48/css/base.css';
    const fetchedUrls: string[] = [];
    const scriptSrcs: string[] = [];

    const doc = createFakeDom();
    const origAppend = doc.head.appendChild.bind(doc.head);
    doc.head.appendChild = (child: IFakeElement) => {
      const res = origAppend(child);
      if (child.tagName === 'SCRIPT' && child.src) {
        scriptSrcs.push(child.src);
        if (child.src.startsWith(docsBase)) {
          const reg = (globalThis as Record<string, Record<string, unknown>>)[FACTORY_REGISTRY_GLOBAL] ?? {};
          reg[cardId] = [
            (_r: unknown, exp: Record<string, unknown>) => {
              exp.__esModule = true;
              exp.default = { Component: () => 'cardGrid' };
            },
            [],
          ];
          (globalThis as Record<string, unknown>)[FACTORY_REGISTRY_GLOBAL] = reg;
          queueMicrotask(() => {
            for (const fn of child.listeners.get('load') ?? []) fn();
          });
        } else {
          queueMicrotask(() => {
            for (const fn of child.listeners.get('error') ?? []) fn();
          });
        }
      }
      return res;
    };

    const pageEl = createFakeElement('script');
    pageEl.textContent = JSON.stringify({
      reference: rootRef,
      hostBase: platformBase,
      providers: { docs: docsBase },
      catalog: { [rootRef]: { id: rootRef } },
    });
    const rootEl = createFakeElement('div');
    doc.setElement('pageContent', pageEl);
    doc.setElement('root', rootEl);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('location', { href: 'https://docs.mosetta.link/workbench/pages/home' });
    vi.stubGlobal('fetch', (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`) {
        return Promise.resolve(new Response(JSON.stringify({
          id: cardId,
          integrity: 'sha256-9LjERVP5ui7jNUnsyUCzN29z5LaRAtz4wcKZTrctJco=',
          assets: ['cardGrid.styles.css'],
          dependencies: [baseCss],
        }), { status: 200 }));
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    });
    (globalThis as Record<string, unknown>)[FACTORY_REGISTRY_GLOBAL] = {
      [rootRef]: [
        (_r: unknown, exp: Record<string, unknown>) => {
          exp.__esModule = true;
          exp.default = { mount: () => undefined };
        },
        [],
      ],
    };

    const boot = await start();
    expect(boot).not.toBeNull();
    const loaded = await boot!.holder.loadModule(cardRef);
    expect(loaded.error).toBeUndefined();
    expect(loaded.module).toBeDefined();
    expect(fetchedUrls).toEqual([`${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.json`]);
    expect(fetchedUrls.some((u) => u.endsWith('.css.json'))).toBe(false);
    expect(scriptSrcs).toEqual([
      `${docsBase}@mosetta/docs@0.0.20/cardGrid/cardGrid.component.js?v=9LjERVP5ui7jNUns`,
    ]);
  });
});
