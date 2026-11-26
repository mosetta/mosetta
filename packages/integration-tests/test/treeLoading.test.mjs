// Drives the runtime's start() (the logic every script facet boots through) against a
// fake DOM + System to verify tree loading over several code sources: the page never says where
// its code lives — an entity the catalog slice places with a source loads from that source's base
// (blocks, packages and singletons alike), one it places with the host loads from the host
// whoever imports it; an id the catalog does not know co-locates with its importer, a singleton
// without an entry goes to the host. Bundled straight from the TS source
// (the bootstrap IIFE artifact is gone — the runtime ships as a dependency artifact now).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

const APP = '_ns_demo_t_component_n_main_v_0_0_1';
const HELLO = '_ns_demo_t_component_n_hello_v_0_0_1';
const CARD = '_ns_shop_t_component_n_card_v_0_0_1';
const LAZY = '_ns_demo_t_component_n_later_v_0_0_1';
const FALLBACK = '_ns_demo_t_component_n_fallback_v_0_0_1';
const DAYJS = '_ns_package_t_package_n_dayjs_v_1_0_0';
const ZUSTAND = '_ns_package_t_package_n_zustand_v_4_0_0';
// a package of the host's: a block of shop (a palette built over the host) imports it
const JSX = '_ns_package_t_package_n_react_jsx-runtime_v_19_2_0';
// a block of shop the page's slice does not name (placed in the editor), first asked of the host
const PLACED = '_ns_shop_t_component_n_banner_v_0_0_1';
const SHOP = 'https://cdn-shop.example/';
const HOST = 'https://host.example/site/';

// page tree: main + hello from the host, card of the source "shop" (its catalog entry says so —
// the node does not), a lazy node; react and zustand pinned singletons, zustand lying with shop
const tree = {
  id: 'root',
  reference: APP,
  settings: { versions: { shared: { react: { singleton: true, version: '19.2.0' }, zustand: { singleton: true, version: '4.0.0' } } } },
  providers: { shop: SHOP },
  catalog: {
    [CARD]: { id: CARD, provider: 'shop' },
    [DAYJS]: { id: DAYJS, provider: 'shop' },
    [ZUSTAND]: { id: ZUSTAND, provider: 'shop' },
    [JSX]: { id: JSX },
  },
  children: [
    { id: 'h', reference: HELLO },
    { id: 'c', reference: CARD },
    { id: 'lz', reference: LAZY, lazy: true, children: [] },
  ],
  fallback: FALLBACK,
};

describe('tree loading over several code sources', () => {
  const rootEl = { attrs: {}, innerHTML: '', setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } };
  const fetchedUrls = [];
  const importedUrls = [];
  let boot = null;

  beforeAll(async () => {
    const els = { pageContent: { textContent: JSON.stringify(tree) }, root: rootEl };
    globalThis.__mosetta__ = {};
    globalThis.document = {
      readyState: 'complete',
      getElementById: (id) => els[id],
      querySelectorAll: () => [],
      createElement: () => {
        const listeners = {};
        return {
          addEventListener(ev, fn) { listeners[ev] = fn; },
          removeEventListener() {},
          remove() {},
          _trigger(ev) { listeners[ev]?.(); },
        };
      },
      head: {
        appendChild(el) {
          if (el.src) {
            importedUrls.push(el.src);
            if (el.src.includes(PLACED) && !el.src.startsWith(SHOP)) {
              queueMicrotask(() => el._trigger('error'));
              return;
            }
            const m = /\/modules\/([^/?#]+)\//.exec(el.src);
            if (m) {
              globalThis.__mosetta__[m[1]] = [
                (_r, exp) => { exp.__esModule = true; exp.default = { Component() {} }; },
                [],
              ];
            }
            queueMicrotask(() => el._trigger('load'));
          }
        },
      },
    };
    globalThis.location = { href: HOST };

    // the placed block's descriptor lies with shop alone
    globalThis.fetch = (u) => {
      fetchedUrls.push(u);
      const missing = String(u).includes(PLACED) && !String(u).startsWith(SHOP);
      return Promise.resolve({ ok: !missing, json: () => Promise.resolve({ id: PLACED, dependencies: [] }) });
    };

    // bundle start() straight from the runtime source — same shape a script facet consumes
    const bundled = await esbuild.build({
      stdin: {
        contents: 'import { start } from \'@mosetta/runtime/bootstrap\';\nglobalThis.__start = start;\n',
        resolveDir: here,
        loader: 'ts',
      },
      bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false,
    });
    new Function(bundled.outputFiles[0].text)();
    boot = await globalThis.__start();
  }, 120_000);

  it('loads each module from the source its catalog entry names; lazy node skipped', () => {
    const urlOf = (ref) => importedUrls.find((u) => u.includes(`/${ref}/`));
    expect(urlOf(APP).startsWith(`${HOST}modules/`), 'root loads from host').toBeTruthy();
    expect(urlOf(HELLO).startsWith(`${HOST}modules/`), 'host component loads from host').toBeTruthy();
    expect(urlOf(FALLBACK).startsWith(`${HOST}modules/`), 'fallback loads from host').toBeTruthy();
    expect(urlOf(CARD).startsWith(`${SHOP}modules/`), 'a block of another source loads from its base').toBeTruthy();
    expect(urlOf(LAZY), 'lazy node is NOT preloaded (loads on demand)').toBe(undefined);
  });

  it('fetches co-located descriptors only for entities outside the slice, no manifest fetches', () => {
    // unified catalog: an entity outside the slice is fetched via its co-located `<id>.json`
    // descriptor; one in the slice is never asked for
    expect(fetchedUrls.some((u) => u === `${HOST}modules/${HELLO}/${HELLO}.json`), 'host descriptor fetched co-located').toBeTruthy();
    expect(fetchedUrls.some((u) => String(u).includes(`${CARD}.json`)), 'an entity of the slice is not fetched').toBe(false);
    expect(fetchedUrls.some((u) => String(u).includes('styles.json')), 'no styles.json manifest fetch (dead, superseded by the unified catalog)').toBe(false);
  });

  it('resolver: an id goes where the catalog places it; an unknown one co-locates with its importer', () => {
    // resolver (installed by the idempotent prolog)
    const cardParent = `${SHOP}modules/${CARD}/${CARD}.js`;
    const helloParent = `${HOST}modules/${HELLO}/${HELLO}.js`;
    const lodash = '_ns_package_t_package_n_lodash_v_1_0_0';
    expect(globalThis.__mosettaLoader__.resolve(DAYJS, helloParent), 'a package the catalog places with shop, imported by a host block').toBe(`${SHOP}modules/${DAYJS}/${DAYJS}.js`);
    expect(globalThis.__mosettaLoader__.resolve(lodash, cardParent).startsWith(`${SHOP}modules/`), 'an id the catalog does not know co-locates with the importer').toBeTruthy();
    expect(globalThis.__mosettaLoader__.resolve(lodash, helloParent).startsWith(`${HOST}modules/`), 'the same id imported by a host block stays with the host').toBeTruthy();
    expect(globalThis.__mosettaLoader__.resolve(JSX, cardParent), 'a package the catalog places with the host, imported by shop\'s block').toBe(`${HOST}modules/${JSX}/${JSX}.js`);
  });

  it('resolver: a singleton goes where its aligned version lies, the host when nowhere', () => {
    const cardParent = `${SHOP}modules/${CARD}/${CARD}.js`;
    const helloParent = `${HOST}modules/${HELLO}/${HELLO}.js`;
    expect(
      globalThis.__mosettaLoader__.resolve('_ns_package_t_package_n_react_v_18_0_0', cardParent),
      'a singleton without an entry: the host base, collapsed to the pinned version',
    ).toBe(`${HOST}modules/_ns_package_t_package_n_react_v_19_2_0/_ns_package_t_package_n_react_v_19_2_0.js`);
    expect(
      globalThis.__mosettaLoader__.resolve('_ns_package_t_package_n_zustand_v_3_0_0', helloParent),
      'a singleton aligned to a version only shop has: shop, even from a host block',
    ).toBe(`${SHOP}modules/${ZUSTAND}/${ZUSTAND}.js`);
  });

  it('a block the slice does not name is found at the tile host that has it — a failure asked elsewhere is tried again', async () => {
    const asked = await boot.holder.loadModule(PLACED, HOST);
    expect(asked.error, 'not at the host it was asked of — found at shop').toBeUndefined();
    expect(importedUrls.filter((u) => u.includes(PLACED))).toEqual([`${SHOP}modules/${PLACED}/${PLACED}.js`]);
    expect(fetchedUrls.filter((u) => String(u).includes(PLACED)), 'the host first, then shop').toEqual([
      `${HOST}modules/${PLACED}/${PLACED}.json`,
      `${SHOP}modules/${PLACED}/${PLACED}.json`,
    ]);
    expect(boot.holder.getModule(PLACED)?.module, 'handed over').toBeTruthy();
  });

  it('start() returns the mount contract: { rootEl, tree, holder }; holder wired', () => {
    // start() returns the mount contract: rootEl + tree + holder — mounting is the
    // script facet's business, not the runtime's
    expect(boot.rootEl, 'start() resolves with the mount target').toBe(rootEl);
    expect(boot.tree.reference, 'start() resolves with the parsed page tree').toBe(APP);
    expect(typeof boot.holder.getModule, 'start() resolves with the modules holder').toBe('function');
    expect(rootEl.getAttribute('data-modules-holder'), 'holder wired on root').toBe('__mosettaModules__');
    expect(boot.holder.getModule(APP), 'root module reachable through the holder').toBeTruthy();
  });
});
