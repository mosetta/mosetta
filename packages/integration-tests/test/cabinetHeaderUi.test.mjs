// DOM verification for Cabinet TopBar across all 4 auth states (loading, signed-out, failed, ready),
// flat account layout without <details>, and single-flight Sign out with error + retry recovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const modules = fs.realpathSync(path.join(here, '../node_modules'));
const workspaceRoot = path.resolve(here, '../../..');

describe('Cabinet TopBar stable header (PM-0016)', () => {
  let tmp;
  let dom;
  let app;
  let root;
  let savedFetch;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-cabinet-header-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://platform.mosetta.dev/',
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
          export { TopBar } from '${workspaceRoot}/apps/cabinet/tiles/projects/cabinet.tsx';
          export { createRoot } from 'react-dom/client';
          export { act, createElement } from 'react';
        `,
        resolveDir: path.join(workspaceRoot, 'apps/cabinet'),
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
      },
    });
    const outPath = path.join(tmp, 'cabinet-header.mjs');
    fs.writeFileSync(outPath, built.outputFiles[0].text);
    app = await import(pathToFileURL(outPath).href);
    root = app.createRoot(document.getElementById('root'));
    savedFetch = globalThis.fetch;
  }, 120_000);

  beforeEach(() => {
    globalThis.fetch = savedFetch;
  });

  afterAll(async () => {
    globalThis.fetch = savedFetch;
    if (root) await app.act(async () => root.unmount());
    dom?.window.close();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function render(props) {
    await app.act(async () => root.render(app.createElement(app.TopBar, props)));
  }

  it('@ui:cabinet.shell.stable-header renders loading skeleton, empty signed-out/error states, flat authenticated controls, and single-flight sign-out with retry', async () => {
    // 1. Loading: shows fixed-height skeleton, never flashes Sessions and keys
    await render({ account: null, auth: 'https://auth.mosetta.dev', accountUrl: 'https://auth.mosetta.dev/account', status: 'loading' });
    expect(document.querySelector('[data-test-id="cab-account-skeleton"]')).toBeTruthy();
    expect(document.querySelector('[data-test-id="cab-account-link"]')).toBeNull();
    expect(document.querySelector('[data-test-id="cab-sign-out"]')).toBeNull();

    // 2. Signed-out: no Sessions and keys link or skeleton
    await render({ account: null, auth: 'https://auth.mosetta.dev', accountUrl: 'https://auth.mosetta.dev/account', status: 'signed-out' });
    expect(document.querySelector('[data-test-id="cab-account-skeleton"]')).toBeNull();
    expect(document.querySelector('[data-test-id="cab-account-link"]')).toBeNull();
    expect(document.querySelector('[data-test-id="cab-sign-out"]')).toBeNull();

    // 3. Error state: no misleading account links
    await render({ account: null, auth: 'https://auth.mosetta.dev', accountUrl: 'https://auth.mosetta.dev/account', status: 'failed' });
    expect(document.querySelector('[data-test-id="cab-account-skeleton"]')).toBeNull();
    expect(document.querySelector('[data-test-id="cab-account-link"]')).toBeNull();

    // 4. Authenticated: flat horizontal controls without <details>
    const account = { login: 'alice', limit: 3, owned: 1, projects: [] };
    await render({ account, auth: 'https://auth.mosetta.dev', accountUrl: 'https://auth.mosetta.dev/account', status: 'ready' });
    expect(document.querySelector('details.cab-who')).toBeNull();
    expect(document.querySelector('[data-test-id="cab-account-controls"]')).toBeTruthy();
    expect(document.querySelector('[data-test-id="cab-account-identity"]')?.textContent).toContain('alice');
    const accountLink = document.querySelector('[data-test-id="cab-account-link"]');
    expect(accountLink?.getAttribute('href')).toBe('https://auth.mosetta.dev/account');
    const signOutBtn = document.querySelector('[data-test-id="cab-sign-out"]');
    expect(signOutBtn?.getAttribute('aria-label')).toBe('Sign out');

    // 5. Sign out: double-click guard sends only one request, surfaces error on failure, and allows retry
    let resolveFirst;
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFirst = () => resolve({ ok: false, status: 500, url: 'https://platform.mosetta.dev/error' });
        });
      }
      return Promise.resolve({ ok: false, status: 503, url: 'https://platform.mosetta.dev/error' });
    };

    await app.act(async () => {
      signOutBtn.click();
      signOutBtn.click();
    });
    expect(calls).toBe(1);
    expect(signOutBtn.disabled).toBe(true);
    expect(signOutBtn.getAttribute('data-pending')).toBe('true');

    await app.act(async () => resolveFirst());
    expect(signOutBtn.disabled).toBe(false);
    expect(document.querySelector('[data-test-id="cab-sign-out-error"]')?.getAttribute('role')).toBe('alert');

    // Retry works cleanly after error
    await app.act(async () => signOutBtn.click());
    expect(calls).toBe(2);
  });
});
