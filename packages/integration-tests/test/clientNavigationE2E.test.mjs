// A client-side move end to end: a real page booted in jsdom from the dev server, a
// click on a link block — the document of the next page is fetched, the tree swapped in place:
// the block both pages share under one node id keeps its DOM and its state, the words of the
// next page appear, the address and the title follow, and Back brings the first page back.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jsdom from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { freePort } from './harness/freePort.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { KIT_VERSION } from './harness/editorVersion.mjs';

const { JSDOM, requestInterceptor } = jsdom;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

// The kit's table sheets arrive late, the way a sheet from a far CDN does: its code is in long
// before its css — the moment the editor's canvas used to be drawn raw
const SLOW_SHEET = /table[^/]*\.css/;
const slowSheets = requestInterceptor(async (request) => {
  if (SLOW_SHEET.test(request.url)) await new Promise((resolve) => setTimeout(resolve, 400));
  // nothing returned: the request goes on as usual — only later
});

describe('client navigation e2e', () => {
  let dev = null;
  let contentRoot = '';
  let dom = null;
  let win = null;
  const errors = [];

  async function until(what, cond, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout: ${what}`);
  }

  const q = (sel) => win.document.querySelector(sel);
  const greeting = () => q('[data-node-setting="greeting"]')?.textContent ?? null;
  const click = (el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

  beforeAll(async () => {
    contentRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-nav-')));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    dev = await startDev({ ...nodeBinding, root, contentRoot, port: await freePort(), typecheck: false });
    dom = await JSDOM.fromURL(`${dev.origin}/nav/a`, {
      resources: { interceptors: [slowSheets] },
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(w) {
        // jsdom provides neither fetch nor MessageChannel in the realm — bridge node's
        w.fetch = (input, init) => globalThis.fetch(input, init);
        w.MessageChannel = MessageChannel;
        w.scrollTo = () => undefined;
        const error = w.console.error.bind(w.console);
        w.console.error = (...args) => {
          errors.push(args.map(String).join(' '));
          error(...args);
        };
      },
    });
    win = dom.window;
    await until('the first page booted and its blocks rendered', () => q('[data-counter]') !== null && greeting() === 'page-a');
    // the server-rendered markup is there at once; the handlers only after hydration — a react
    // fiber on the element says the tree is live
    await until('the page hydrated', () => Object.keys(q('[data-counter]')).some((k) => k.startsWith('__reactFiber')));
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    dom?.window.close();
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('a click on a link moves in place: the shared block keeps its DOM and state, the next page\'s words and title arrive', async () => {
    click(q('[data-counter]'));
    await until('the count grew', () => q('[data-counter]')?.getAttribute('data-counter') === '1');
    const counterEl = q('[data-counter]');
    win.__realmMark = 'still-here';
    const link = q('a.ui-link');
    expect(link?.getAttribute('href'), 'the link block names the other page').toBe('/nav/b');
    click(link);
    await until('the next page is in', () => greeting() === 'page-b');
    expect(win.__realmMark, 'no document load happened').toBe('still-here');
    expect(win.location.pathname, 'the address followed').toBe('/nav/b');
    expect(win.document.title, 'the title followed').toBe('Nav B');
    expect(q('[data-counter]'), 'the shared block is the very same element').toBe(counterEl);
    expect(counterEl.getAttribute('data-counter'), 'with its state').toBe('1');
    expect(q('a.ui-link')?.getAttribute('href'), 'the link of the next page').toBe('/nav/a');
    expect(win.history.state, 'the entry wears the router\'s mark').toMatchObject({ mosetta: {} });
  });

  it('Back brings the first page back, in place too', async () => {
    win.history.back();
    await until('the first page is back', () => greeting() === 'page-a');
    expect(win.location.pathname).toBe('/nav/a');
    expect(win.document.title).toBe('Nav A');
    expect(win.__realmMark).toBe('still-here');
    expect(q('[data-counter]')?.getAttribute('data-counter'), 'the shared block never remounted').toBe('1');
    const hydration = errors.filter((e) => /hydrat/i.test(e));
    expect(hydration, 'no hydration complaints along the way').toEqual([]);
  });

  it('a module loaded later is handed over with its stylesheets applied — never rendered raw', async () => {
    // the kit's button stands on neither page: its css (the kit's button and base sheets) is not in
    // the document — the case of the editor's tree and canvas, mounted after the page booted
    const BUTTON = `@mosetta/ui-kit-react@${KIT_VERSION}/button/component`;
    const sheets = () => [...win.document.querySelectorAll('link[rel="stylesheet"]')];
    const before = new Set(sheets());
    const loaded = await win.__mosettaModules__.loadModule(BUTTON);
    expect(loaded.error, 'the module loaded').toBeUndefined();
    const added = sheets().filter((link) => !before.has(link));
    expect(added.length, 'its stylesheets were put in').toBeGreaterThan(0);
    // the loader hands the module over only once its css is in place — whoever renders it next
    // renders it styled
    expect(added.filter((link) => link.sheet === null).map((link) => link.href), 'all of them applied by then').toEqual([]);
  });

  it('a module is not seen before its stylesheets are in place — not even by a render that comes early', async () => {
    // the trap the editor's canvas fell into: its code was in, its sheet on the way, and a render
    // retried by a neighbour's sheet arriving found it through getModule and drew it raw
    const TABLE = `@mosetta/ui-kit-react@${KIT_VERSION}/table/component`;
    const holder = win.__mosettaModules__;
    const sheets = () => [...win.document.querySelectorAll('link[rel="stylesheet"]')];
    const before = new Set(sheets());
    const loading = holder.loadModule(TABLE);
    expect(holder.loadModule(TABLE), 'one promise while it is on its way').toBe(loading);
    // watch it the way a render would: the first moment getModule shows it, its sheets are applied
    let seenRaw = null;
    while (!holder.getModule(TABLE)) await new Promise((r) => setTimeout(r, 0));
    const added = sheets().filter((link) => !before.has(link));
    expect(added.length, 'its sheets were in the document when it became visible').toBeGreaterThan(0);
    seenRaw = added.filter((link) => link.sheet === null).map((link) => link.href);
    expect(seenRaw, 'and none of them still on the way').toEqual([]);
    expect((await loading).error, 'and it loaded').toBeUndefined();
  });
});

