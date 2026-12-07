// Real Workbench SecretsView against real handleHostSecrets + ProjectSecrets (AES-GCM).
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
const SEAL_KEY = btoa('p'.repeat(32));

describe('Workbench Secrets UI with real handleHostSecrets', () => {
  let tmp, dom, app, root, secretsStore, projectConfig, secretRequests, savedFetch;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-secrets-ui-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://shop.mosetta.dev/workbench/secrets',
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
          export { SecretsView } from '${source}/editor/tiles/content/secretsView.tsx';
          export { ProjectInfoStore } from '${source}/editor/tiles/workbench/projectInfo.ts';
          export { handleHostSecrets } from '${source}/host-platform/src/host/hostSecrets.ts';
          export { ProjectSecrets, MemorySecrets, aesGcmSealer } from '${source}/server/src/secrets/index.ts';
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
        '@mosetta/ui/select.css': path.join(source, 'ui/css/select.css'),
      },
      plugins: [{
        name: 'react-port',
        setup(build) {
          build.onResolve({ filter: /^@mosetta\/react$/ }, () => ({ path: 'react-port', namespace: 'test' }));
          build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
            contents: `
              export const useComponent = () => null;
              export const useDi = () => null;
              export const useDiOptional = () => null;
              export const useNodeOptional = () => null;
            `,
            loader: 'js',
            resolveDir: here,
          }));
        },
      }],
    });
    const output = path.join(tmp, 'secrets-ui.mjs');
    fs.writeFileSync(output, built.outputFiles[0].text);
    app = await import(pathToFileURL(output).href);
    savedFetch = globalThis.fetch;
  }, 60_000);

  beforeEach(() => {
    app.ProjectInfoStore.reset();
    secretsStore = new app.ProjectSecrets(new app.MemorySecrets(), app.aesGcmSealer(() => Promise.resolve(SEAL_KEY)));
    secretRequests = [];
    projectConfig = {
      host: 'shop.mosetta.dev',
      projectId: 'proj-shop',
      owner: true,
      may: [{ projectId: 'proj-shop', permission: 'secrets.manage', scopeId: '*' }],
      capabilities: { secrets: '/__mosetta__/secrets' },
      store: secretsStore,
      failNextGet: false,
    };
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === '/__mosetta__/project') {
        return Response.json({
          host: projectConfig.host,
          may: projectConfig.may,
          capabilities: projectConfig.capabilities,
        });
      }
      secretRequests.push({ url, method: init.method ?? 'GET' });
      if (projectConfig.failNextGet && (init.method ?? 'GET') === 'GET') {
        projectConfig.failNextGet = false;
        return Response.json({ error: { code: 'INTERNAL', message: 'temporary outage' } }, { status: 500 });
      }
      const req = new Request(new URL(url, 'https://shop.mosetta.dev'), init);
      return app.handleHostSecrets(req, { via: 'workos', login: 'owner@mosetta.dev' }, projectConfig.store, projectConfig.projectId, projectConfig.owner);
    };
    root = app.createRoot(document.getElementById('root'));
  });

  afterEach(async () => {
    await app.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
  });

  afterAll(() => {
    dom?.window.close();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function waitIdle() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const section = document.querySelector('[data-test-id="workbench-secrets"]');
      if (section && section.getAttribute('aria-busy') === 'false') return;
      await app.act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
  }

  async function mount() {
    await app.act(async () => {
      root.render(app.createElement(app.SecretsView));
    });
    await waitIdle();
  }

  async function setInput(testId, value) {
    const input = document.querySelector(`[data-test-id="${testId}"]`);
    expect(input, `missing input ${testId}`).toBeTruthy();
    await app.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  }

  async function click(testId, scope = document) {
    const el = scope.querySelector(`[data-test-id="${testId}"]`);
    expect(el, `missing element ${testId}`).toBeTruthy();
    await app.act(async () => {
      el.click();
    });
    await waitIdle();
  }

  it('@ui:workbench.secrets.crud-and-masking creates, masks sealed secrets, rotates, and deletes with 2-step warning confirmation', async () => {
    await mount();
    expect(document.querySelector('[data-test-id="site-secrets"]')).toBeTruthy();
    expect(document.querySelector('select')).toBeNull();

    // 1. Create a sealed secret
    await setInput('site-secret-name', 'STRIPE_KEY');
    await setInput('site-secret-value', 'sk_live_never_leak_999');
    await click('site-secret-save');

    const sealedRow = document.querySelector('li[data-test-id="site-secret"][data-name="STRIPE_KEY"]');
    expect(sealedRow).toBeTruthy();
    expect(sealedRow.querySelector('[data-test-id="site-secret-sealed-badge"]')?.textContent).toBe('sealed');
    // Sealed value must never appear in the DOM or any request URL
    expect(document.body.textContent).not.toContain('sk_live_never_leak_999');
    expect(secretRequests.every((r) => !r.url.includes('sk_live_never_leak_999'))).toBe(true);

    // 2. Create a plain setting using the unified Select for scope ('/')
    await setInput('site-secret-name', 'PUBLIC_REGION');
    await setInput('site-secret-value', 'eu-west-1');
    const sealedCheckbox = document.querySelector('[data-test-id="site-secret-sealed"]');
    await app.act(async () => {
      sealedCheckbox.click();
    });
    await click('site-secret-scope');
    const allOption = document.querySelector('[data-select-menu] [role="option"][data-value="/"]');
    expect(allOption).toBeTruthy();
    await app.act(async () => {
      allOption.click();
    });
    await click('site-secret-save');

    const plainRow = document.querySelector('li[data-test-id="site-secret"][data-name="PUBLIC_REGION"]');
    expect(plainRow).toBeTruthy();
    expect(plainRow.getAttribute('data-scope')).toBe('/');
    expect(plainRow.querySelector('[data-test-id="site-secret-plain-value"]')?.textContent).toBe('eu-west-1');

    // 3. Rotate the sealed secret: form pre-fills name & scope, leaves value blank
    await click('site-secret-rotate', sealedRow);
    expect(document.querySelector('[data-test-id="site-secret-name"]').value).toBe('STRIPE_KEY');
    expect(document.querySelector('[data-test-id="site-secret-value"]').value).toBe('');
    await setInput('site-secret-value', 'sk_live_rotated_777');
    await click('site-secret-save');
    expect(document.body.textContent).not.toContain('sk_live_rotated_777');
    const decrypted = await secretsStore.resolve('proj-shop', 'shop', 'booking', 'STRIPE_KEY');
    expect(decrypted).toBe('sk_live_rotated_777');

    // 4. 2-step removal confirmation with warning; cancel keeps row, confirm deletes it
    await click('site-secret-remove', plainRow);
    const confirmBox = plainRow.querySelector('[data-test-id="site-secret-confirm-remove"]');
    expect(confirmBox?.textContent).toContain('PUBLIC_REGION');
    expect(confirmBox?.textContent).toContain('immediately revokes');
    await click('site-secret-remove-cancel', plainRow);
    expect(document.querySelector('li[data-test-id="site-secret"][data-name="PUBLIC_REGION"]')).toBeTruthy();

    await click('site-secret-remove', plainRow);
    await click('site-secret-remove-confirm', plainRow);
    expect(document.querySelector('li[data-test-id="site-secret"][data-name="PUBLIC_REGION"]')).toBeNull();
  });

  it('@ui:workbench.secrets.permission-and-unavailable shows read-only stub without secrets.manage, handles 403/501, and retries transient errors', async () => {
    // 1. Editor without secrets.manage sees read-only stub WITHOUT sending privileged requests
    projectConfig.owner = false;
    projectConfig.may = [{ projectId: 'proj-shop', permission: 'content.edit', scopeId: 'common' }];
    await mount();
    expect(document.querySelector('[data-test-id="wb-secrets-forbidden"]')?.textContent).toContain('secrets.manage');
    expect(document.querySelector('[data-test-id="site-secret-form"]')).toBeNull();
    expect(secretRequests).toHaveLength(0);

    // 2. When allowances were omitted from /__mosetta__/project, server 403 still transitions to forbidden stub
    await app.act(async () => root.unmount());
    root = app.createRoot(document.getElementById('root'));
    app.ProjectInfoStore.reset();
    projectConfig.may = undefined;
    projectConfig.owner = false;
    await mount();
    expect(document.querySelector('[data-test-id="wb-secrets-forbidden"]')).toBeTruthy();
    expect(secretRequests).toHaveLength(1);

    // 3. Host returning 501 NO_SECRETS renders unavailable state clearly
    await app.act(async () => root.unmount());
    root = app.createRoot(document.getElementById('root'));
    app.ProjectInfoStore.reset();
    projectConfig.owner = true;
    projectConfig.may = [{ projectId: 'proj-shop', permission: '*', scopeId: '*' }];
    projectConfig.store = null;
    await mount();
    expect(document.querySelector('[data-test-id="wb-secrets-unavailable"]')?.textContent).toContain('root key');

    // 4. Transient 500 surfaces failed state with Retry that recovers
    await app.act(async () => root.unmount());
    root = app.createRoot(document.getElementById('root'));
    app.ProjectInfoStore.reset();
    projectConfig.store = secretsStore;
    projectConfig.failNextGet = true;
    await mount();
    expect(document.querySelector('[data-test-id="wb-secrets-failed"]')?.textContent).toContain('temporary outage');
    await click('wb-secrets-retry');
    expect(document.querySelector('[data-test-id="site-secrets"]')).toBeTruthy();
  });
});
