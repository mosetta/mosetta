// Drives the runtime's start() (the logic every script facet boots through) against a
// fake DOM + System to verify per-module-provider tree loading (multi-provider):
// each node loads from ITS provider, the resolver co-locates isolated deps with the importer's
// provider and routes singletons to the host base. Bundled straight from the TS source (the
// bootstrap IIFE artifact is gone — the runtime ships as a dependency artifact now).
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
const SHOP = 'https://cdn-shop.example/';
const HOST = 'https://host.example/site/';

// page tree: main + hello from host, card from provider "shop", a lazy node; react pinned singleton
const tree = {
  id: 'root',
  reference: APP,
  settings: { versions: { shared: { react: { singleton: true, version: '19.2.0' } } } },
  providers: { shop: SHOP },
  children: [
    { id: 'h', reference: HELLO },
    { id: 'c', reference: CARD, provider: 'shop' },
    { id: 'lz', reference: LAZY, lazy: true, children: [] },
  ],
  fallback: FALLBACK,
};

describe('per-module provider tree loading', () => {
  const rootEl = { attrs: {}, innerHTML: '', setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; } };
  const fetchedUrls = [];
  const importedUrls = [];
  let boot = null;

  beforeAll(async () => {
    const els = { pageContent: { textContent: JSON.stringify(tree) }, root: rootEl };
    globalThis.document = {
      readyState: 'complete',
      getElementById: (id) => els[id],
      createElement: () => ({}),
      head: { appendChild() {} },
    };
    globalThis.location = { href: HOST };

    globalThis.fetch = (u) => { fetchedUrls.push(u); return Promise.resolve({ ok: true, json: () => Promise.resolve([]) }); };

    globalThis.System = {
      resolve(id) { return `ORIG:${id}`; },
      import(url) {
        importedUrls.push(url);
        return Promise.resolve({ default: { Component() {} } }); // namespace stub: grains DEFAULT-export
      },
    };

    // bundle start() straight from the runtime source — same shape a script facet consumes
    const bundled = await esbuild.build({
      stdin: {
        contents: 'import { start } from \'@distrojs/runtime/bootstrap\';\nglobalThis.__start = start;\n',
        resolveDir: here,
        loader: 'ts',
      },
      bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false,
    });
    new Function(bundled.outputFiles[0].text)();
    boot = await globalThis.__start();
  }, 120_000);

  it('loads each module from its provider; lazy node skipped', () => {
    const urlOf = (ref) => importedUrls.find((u) => u.includes(`/${ref}/`));
    expect(urlOf(APP).startsWith(`${HOST}modules/`), 'root loads from host').toBeTruthy();
    expect(urlOf(HELLO).startsWith(`${HOST}modules/`), 'host component loads from host').toBeTruthy();
    expect(urlOf(FALLBACK).startsWith(`${HOST}modules/`), 'fallback loads from host').toBeTruthy();
    expect(urlOf(CARD).startsWith(`${SHOP}modules/`), 'cross-provider component loads from its provider').toBeTruthy();
    expect(urlOf(LAZY), 'lazy node is NOT preloaded (loads on demand)').toBe(undefined);
  });

  it('fetches co-located descriptors per entity, no manifest fetches', () => {
    // unified catalog: envelope without a slice → entities are fetched via targeted
    // co-located `<id>.json` descriptors from the entity's provider; no manifest fetches remain
    expect(fetchedUrls.some((u) => u === `${HOST}modules/${HELLO}/${HELLO}.json`), 'host descriptor fetched co-located').toBeTruthy();
    expect(fetchedUrls.some((u) => u === `${SHOP}modules/${CARD}/${CARD}.json`), 'foreign descriptor fetched from ITS provider').toBeTruthy();
    expect(fetchedUrls.some((u) => String(u).includes('styles.json')), 'no styles.json manifest fetch (dead, superseded by the unified catalog)').toBe(false);
  });

  it('resolver: isolated dep co-located with the importer provider, singleton routed to host', () => {
    // resolver (installed by the idempotent prolog) — deps of the cross-provider card
    const cardParent = `${SHOP}modules/${CARD}/${CARD}.js`;
    const lodash = '_ns_package_t_package_n_lodash_v_1_0_0';
    const react = '_ns_package_t_package_n_react_v_18_0_0';
    expect(globalThis.System.resolve(lodash, cardParent).startsWith(`${SHOP}modules/`), 'isolated dep co-located with the card provider').toBeTruthy();
    expect(
      globalThis.System.resolve(react, cardParent),
      'singleton dep routed to host base + collapsed to pinned version',
    ).toBe(`${HOST}modules/_ns_package_t_package_n_react_v_19_2_0/_ns_package_t_package_n_react_v_19_2_0.js`);
  });

  it('start() returns the mount contract: { rootEl, tree, holder }; holder wired', () => {
    // start() returns the mount contract: rootEl + tree + holder — mounting is the
    // script facet's business, not the runtime's
    expect(boot.rootEl, 'start() resolves with the mount target').toBe(rootEl);
    expect(boot.tree.reference, 'start() resolves with the parsed page tree').toBe(APP);
    expect(typeof boot.holder.getModule, 'start() resolves with the modules holder').toBe('function');
    expect(rootEl.getAttribute('data-modules-holder'), 'holder wired on root').toBe('__distrojsModules__');
    expect(boot.holder.getModule(APP), 'root module reachable through the holder').toBeTruthy();
  });
});
