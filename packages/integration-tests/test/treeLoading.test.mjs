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
import { parseTileArtifactPath, tileArtifactPath } from '@mosetta/core/naming';
import { parseDepArtifactPath } from '@mosetta/runtime/naming';

const here = path.dirname(fileURLToPath(import.meta.url));

const APP = 'demo@0.0.1/main/component';
const HELLO = 'demo@0.0.1/hello/component';
const CARD = 'shop@0.0.1/card/component';
const LAZY = 'demo@0.0.1/later/component';
const FALLBACK = 'demo@0.0.1/fallback/component';
const DAYJS = 'deps/dayjs@1.0.0';
const ZUSTAND = 'deps/zustand@4.0.0';
// a package of the host's: a block of shop (a palette built over the host) imports it
const JSX = 'deps/react@19.2.0/jsx-runtime';
// a block of shop the page's slice does not name (placed in the editor), first asked of the host
const PLACED = 'shop@0.0.1/banner/component';
const PLACED_JS = tileArtifactPath(PLACED);
const PLACED_JSON = tileArtifactPath(PLACED, 'json');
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
            if (el.src.includes(PLACED_JS) && !el.src.startsWith(SHOP)) {
              queueMicrotask(() => el._trigger('error'));
              return;
            }
            const rel = String(el.src).replace(SHOP, '').replace(HOST, '').replace(/[?#].*$/, '');
            const id = rel.startsWith('deps/')
              ? (parseDepArtifactPath(rel)?.id ?? rel.replace(/\.m?js$/, ''))
              : (parseTileArtifactPath(rel)?.id ?? rel.replace(/\.m?js$/, ''));
            if (id) {
              globalThis.__mosetta__[id] = [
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
      const missing = String(u).includes(PLACED_JSON) && !String(u).startsWith(SHOP);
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
    const urlOf = (ref) => importedUrls.find((u) => u.includes(`/${tileArtifactPath(ref)}`));
    expect(urlOf(APP).startsWith(HOST), 'root loads from host').toBeTruthy();
    expect(urlOf(HELLO).startsWith(HOST), 'host component loads from host').toBeTruthy();
    expect(urlOf(FALLBACK).startsWith(HOST), 'fallback loads from host').toBeTruthy();
    expect(urlOf(CARD).startsWith(SHOP), 'a block of another source loads from its base').toBeTruthy();
    expect(urlOf(LAZY), 'lazy node is NOT preloaded (loads on demand)').toBe(undefined);
  });

  it('fetches co-located descriptors only for entities outside the slice, no manifest fetches', () => {
    // unified catalog: an entity outside the slice is fetched via its co-located `<tileBase>.<facet>.json`
    // descriptor; one in the slice is never asked for
    expect(fetchedUrls.some((u) => u === `${HOST}${tileArtifactPath(HELLO, 'json')}`), 'host descriptor fetched co-located').toBeTruthy();
    expect(fetchedUrls.some((u) => String(u).includes(tileArtifactPath(CARD, 'json'))), 'an entity of the slice is not fetched').toBe(false);
    expect(fetchedUrls.some((u) => String(u).includes('styles.json')), 'no styles.json manifest fetch (dead, superseded by the unified catalog)').toBe(false);
  });

  it('resolver: an id goes where the catalog places it; an unknown one co-locates with its importer', () => {
    // resolver (installed by the idempotent prolog)
    const cardParent = `${SHOP}${tileArtifactPath(CARD)}`;
    const helloParent = `${HOST}${tileArtifactPath(HELLO)}`;
    const lodash = 'deps/lodash@1.0.0';
    expect(globalThis.__mosettaLoader__.resolve(DAYJS, helloParent), 'a package the catalog places with shop, imported by a host block').toBe(`${SHOP}${DAYJS}/dayjs@1.0.0.js`);
    expect(globalThis.__mosettaLoader__.resolve(lodash, cardParent).startsWith(`${SHOP}deps/`), 'an id the catalog does not know co-locates with the importer').toBeTruthy();
    expect(globalThis.__mosettaLoader__.resolve(lodash, helloParent).startsWith(`${HOST}deps/`), 'the same id imported by a host block stays with the host').toBeTruthy();
    expect(globalThis.__mosettaLoader__.resolve(JSX, cardParent), 'a package the catalog places with the host, imported by shop\'s block').toBe(`${HOST}${JSX}.js`);
  });

  it('resolver: a singleton goes where its aligned version lies, the host when nowhere', () => {
    const cardParent = `${SHOP}${tileArtifactPath(CARD)}`;
    const helloParent = `${HOST}${tileArtifactPath(HELLO)}`;
    expect(
      globalThis.__mosettaLoader__.resolve('deps/react@18.0.0', cardParent),
      'a singleton without an entry: the host base, collapsed to the pinned version',
    ).toBe(`${HOST}deps/react@19.2.0/react@19.2.0.js`);
    expect(
      globalThis.__mosettaLoader__.resolve('deps/zustand@3.0.0', helloParent),
      'a singleton aligned to a version only shop has: shop, even from a host block',
    ).toBe(`${SHOP}${ZUSTAND}/zustand@4.0.0.js`);
  });

  it('a block the slice does not name is found at the tile host that has it — a failure asked elsewhere is tried again', async () => {
    const asked = await boot.holder.loadModule(PLACED, HOST);
    expect(asked.error, 'not at the host it was asked of — found at shop').toBeUndefined();
    expect(importedUrls.filter((u) => u.includes(PLACED_JS))).toEqual([`${SHOP}${PLACED_JS}`]);
    expect(fetchedUrls.filter((u) => String(u).includes(PLACED_JSON)), 'resolved directly from known shop provider without host 404').toEqual([
      `${SHOP}${PLACED_JSON}`,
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
