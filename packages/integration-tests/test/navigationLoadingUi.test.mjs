// Real Workbench navigation hook + overlays + Sidebar pending/skeleton/race/error/prefetch tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const modules = fs.realpathSync(path.join(here, '../node_modules'));
const source = path.resolve(here, '../..');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Workbench navigation loading, race cancellation, shallow fast-path, and error recovery', () => {
  let tmp, dom, app, root, savedFetch;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-nav-ui-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://shop.mosetta.dev/workbench',
      pretendToBeVisual: true,
    });
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const built = await esbuild.build({
      stdin: {
        contents: `
          export { useWorkbenchNavigation, WorkbenchNavOverlays } from '${source}/../node_modules/@mosetta/editor/tiles/workbench/workbenchNavigation.tsx';
          export { createRoot } from 'react-dom/client';
          export { act, createElement } from 'react';
        `,
        resolveDir: here,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'es2022',
      loader: { '.css': 'empty' },
      tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', experimentalDecorators: true } },
      alias: {
        react: path.join(modules, 'react'),
        'react-dom': path.join(modules, 'react-dom'),
        scheduler: path.join(modules, 'scheduler'),
        '@mosetta/ui': path.join(source, 'ui/src/ui.ts'),
        '@mosetta/ui/error-notice.css': path.join(source, 'ui/css/error-notice.css'),
        '@mosetta/ui/top-progress-bar.css': path.join(source, 'ui/css/top-progress-bar.css'),
      },
    });
    const output = path.join(tmp, 'nav-ui.mjs');
    fs.writeFileSync(output, built.outputFiles[0].text);
    app = await import(pathToFileURL(output).href);
    savedFetch = globalThis.fetch;
  }, 60_000);

  beforeEach(() => {
    root = app.createRoot(document.getElementById('root'));
  });

  afterEach(async () => {
    await app.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
    delete globalThis.__mosettaModules__;
  });

  afterAll(() => {
    dom?.window.close();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function makeFakeRouter() {
    const listeners = new Set();
    let pending = false;
    let href = '/workbench';
    const calls = [];
    let backCount = 0;
    const notify = () => {
      for (const listener of listeners) listener();
    };
    return {
      active: true,
      calls,
      get backCount() { return backCount; },
      setPending(next) {
        pending = next;
        notify();
      },
      snapshot() {
        return { pending, href };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      back() {
        backCount += 1;
      },
      attach() {
        return () => undefined;
      },
      navigate(targetHref, options) {
        const d = deferred();
        calls.push({ href: targetHref, options, ...d });
        href = targetHref;
        return d.promise;
      },
    };
  }

  it('@ui:workbench.shell.navigation-loading shows instant progress, delayed >250ms skeleton without white flash, cancels races on rapid clicks/Back, recovers from errors, and prefetches once', async () => {
    const router = makeFakeRouter();
    let latestNav = null;
    function Harness({ routePattern, view }) {
      const nav = app.useWorkbenchNavigation({
        route: { pattern: routePattern, path: '/workbench', params: {}, search: {} },
        view,
        router,
        slowDelayMs: 250,
      });
      latestNav = nav;
      return app.createElement(
        'div',
        { className: 'workbench' },
        app.createElement(
          'main',
          { className: 'workbench__main', 'data-test-id': 'workbench-main' },
          app.createElement(app.WorkbenchNavOverlays, { nav }),
          app.createElement('div', { 'data-test-id': 'previous-content' }, 'Previous view stays mounted'),
        ),
      );
    }

    await app.act(async () => {
      root.render(app.createElement(Harness, { routePattern: '/workbench/{...rest}', view: { view: 'home' } }));
    });

    const bar = () => document.querySelector('[data-test-id="workbench-progress-bar"]');
    const skeleton = () => document.querySelector('[data-test-id="workbench-nav-skeleton"]');
    const errorBox = () => document.querySelector('[data-test-id="workbench-nav-error"]');

    expect(bar()?.getAttribute('data-active')).toBe('false');
    expect(skeleton()).toBeNull();

    // 1. Slow navigation (>250ms): instant progress + pendingHref, NO skeleton at 100ms, skeleton after 260ms, previous content preserved
    await app.act(async () => {
      void latestNav.navigate('/workbench/pages', { view: 'list', kind: 'pages' });
    });
    expect(router.calls[0].options).toBeUndefined();
    expect(bar()?.getAttribute('data-active')).toBe('true');
    expect(latestNav.pendingHref).toBe('/workbench/pages');
    expect(skeleton()).toBeNull();
    expect(document.querySelector('[data-test-id="previous-content"]')).toBeTruthy();

    await app.act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(skeleton(), 'skeleton must stay hidden before 250ms').toBeNull();

    await app.act(async () => {
      await new Promise((r) => setTimeout(r, 180));
    });
    expect(skeleton(), 'skeleton appears after >250ms').toBeTruthy();
    expect(document.querySelector('[data-test-id="previous-content"]'), 'previous content stays mounted (no white flash)').toBeTruthy();

    // 2. Rapid click B while A is still in flight -> A failing later must NOT overwrite B or hang spinner
    await app.act(async () => {
      void latestNav.navigate('/workbench/assistant', { view: 'studio' });
    });
    expect(latestNav.pendingHref).toBe('/workbench/assistant');

    // Stale A rejects after B started -> must be ignored
    await app.act(async () => {
      router.calls[0].reject(new Error('stale A failed'));
      await Promise.resolve();
    });
    expect(errorBox(), 'stale failure ignored').toBeNull();
    expect(latestNav.pendingHref).toBe('/workbench/assistant');

    // B resolves -> clears progress bar and skeleton cleanly
    await app.act(async () => {
      router.calls[1].resolve(true);
      await Promise.resolve();
    });
    expect(bar()?.getAttribute('data-active')).toBe('false');
    expect(skeleton()).toBeNull();
    expect(latestNav.pendingHref).toBeNull();

    // 3. Error recovery: current navigation fails -> shows alert with Retry and Go back
    await app.act(async () => {
      void latestNav.navigate('/workbench/pages', { view: 'list', kind: 'pages' });
    });
    await app.act(async () => {
      router.calls[2].reject(new Error('gateway timeout'));
      await Promise.resolve();
    });
    expect(bar()?.getAttribute('data-active')).toBe('false');
    expect(errorBox()?.textContent).toContain('gateway timeout');

    // Click Retry -> retries the exact failed target and clears error on success
    await app.act(async () => {
      document.querySelector('[data-test-id="workbench-nav-retry"]').click();
    });
    expect(router.calls).toHaveLength(4);
    expect(router.calls[3].href).toBe('/workbench/pages');
    await app.act(async () => {
      router.calls[3].resolve(true);
      await Promise.resolve();
    });
    expect(errorBox()).toBeNull();

    // Fail again and click Go back -> calls router.back() and clears error
    await app.act(async () => {
      void latestNav.navigate('/workbench/assistant', { view: 'studio' });
    });
    await app.act(async () => {
      router.calls[4].resolve(false);
      await Promise.resolve();
    });
    expect(errorBox()).toBeTruthy();
    await app.act(async () => {
      document.querySelector('[data-test-id="workbench-nav-back"]').click();
    });
    expect(errorBox()).toBeNull();
    expect(router.backCount).toBe(1);

    // 4. Browser Back/Forward (popstate) cancels pending state cleanly
    await app.act(async () => {
      void latestNav.navigate('/workbench/pages', { view: 'list', kind: 'pages' });
    });
    expect(bar()?.getAttribute('data-active')).toBe('true');
    await app.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('popstate'));
    });
    expect(latestNav.pendingHref).toBeNull();
    expect(bar()?.getAttribute('data-active')).toBe('false');

    // 5. Hover prefetch warms cross-page document + modules once per route group
    let prefetchCalls = 0;
    let preparedDocs = 0;
    globalThis.__mosettaModules__ = {
      prepare: async () => {
        preparedDocs += 1;
      },
    };
    globalThis.fetch = async () => {
      prefetchCalls += 1;
      return Response.json({ id: 'workbenchList', reference: '@mosetta/editor@0.0.1/page/component', children: [] });
    };
    await app.act(async () => {
      latestNav.prefetch('/workbench/pages', { view: 'list', kind: 'pages' });
      latestNav.prefetch('/workbench/prefabs', { view: 'list', kind: 'prefabs' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(prefetchCalls, 'list route group prefetched only once').toBe(1);
    expect(preparedDocs).toBe(1);

    // 6. Shallow list fast-path when already on /workbench/{kind}
    await app.act(async () => {
      root.render(app.createElement(Harness, { routePattern: '/workbench/{kind}', view: { view: 'list', kind: 'pages' } }));
    });
    await app.act(async () => {
      void latestNav.navigate('/workbench/secrets', { view: 'secrets' });
    });
    expect(router.calls[6].options).toEqual({ shallow: true });
    await app.act(async () => {
      router.calls[6].resolve(true);
      await Promise.resolve();
    });
  });
});
