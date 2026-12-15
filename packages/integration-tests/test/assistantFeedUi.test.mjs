// Real AssistantPanel DOM integration test for fullscreen Feed default, pinned step cards,
// Playground mode toggle with shared thread, error retry, and zero auto-navigation.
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

function sseResponse(events) {
  const payload = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('');
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('PM-0008 Fullscreen Assistant Feed and Playground mode', () => {
  let tmp, dom, app, root, savedFetch, navigatedTo, turnIndex;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-assistant-feed-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://shop.mosetta.dev/workbench/assistant',
      pretendToBeVisual: true,
    });
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Event: dom.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    dom.window.HTMLElement.prototype.scrollTo = () => undefined;
    const built = await esbuild.build({
      stdin: {
        contents: `
          export { AssistantPanel } from '${source}/../node_modules/@mosetta/editor/tiles/workbench/assistant.tsx';
          export { AssistantFeedModel, LEGACY_ASSISTANT_OPEN_KEY } from '${source}/../node_modules/@mosetta/editor/tiles/workbench/assistantFeedModel.ts';
          export { DiContainer } from '${source}/di/src/di.ts';
          export { ROUTER_TOKEN } from '@mosetta/runtime/client';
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
        '@mosetta/ui/composer.css': path.join(source, 'ui/css/composer.css'),
      },
      plugins: [{
        name: 'react-ports',
        setup(build) {
          build.onResolve({ filter: /^@mosetta\/react$/ }, () => ({ path: 'react-port', namespace: 'test' }));
          build.onResolve({ filter: /^@mosetta\/react\/server-action$/ }, () => ({ path: 'sa-port', namespace: 'test' }));
          build.onLoad({ filter: /^react-port$/, namespace: 'test' }, () => ({
            contents: `
              export class ProvidedContext {}
              export const useComponent = () => ({ reference: { namespace: '@mosetta/editor', version: '0.0.1', name: 'workbench' } });
              export const useDi = () => globalThis.__assistantDi;
              export const useDiOptional = (token) => (globalThis.__assistantDi.hasByToken(token) ? globalThis.__assistantDi.getByToken(token) : null);
              export const useRoute = () => ({ pattern: '/workbench/{...rest}', path: '/workbench/assistant', params: {}, search: {} });
            `,
            loader: 'js',
            resolveDir: here,
          }));
          build.onLoad({ filter: /^sa-port$/, namespace: 'test' }, () => ({
            contents: `
              export const useServerAction = () => ({ isSuccess: () => false });
              export const useServerActionCall = () => async () => ({ ok: true, conversations: [] });
            `,
            loader: 'js',
            resolveDir: here,
          }));
        },
      }],
    });
    const output = path.join(tmp, 'assistant-feed.mjs');
    fs.writeFileSync(output, built.outputFiles[0].text);
    app = await import(pathToFileURL(output).href);
    savedFetch = globalThis.fetch;
  }, 60_000);

  beforeEach(() => {
    dom.window.localStorage.clear();
    dom.window.sessionStorage.clear();
    dom.window.history.replaceState({}, '', '/workbench/assistant');
    navigatedTo = [];
    turnIndex = 0;
    const di = new app.DiContainer();
    di.registerValueOfToken(app.ROUTER_TOKEN, {
      active: true,
      navigate: async (href) => {
        navigatedTo.push(href);
        return true;
      },
      back: () => undefined,
      snapshot: () => ({ pending: false, href: '/workbench/assistant' }),
      subscribe: () => () => undefined,
      attach: () => () => undefined,
    });
    globalThis.__assistantDi = di;

    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/listPages')) {
        return Response.json({
          ok: true,
          pages: [{
            name: 'home',
            livePattern: '/',
            drafts: [
              { id: 'draft-v1', pattern: '/' },
              { id: 'draft-v2', pattern: '/' },
            ],
          }],
        });
      }
      turnIndex += 1;
      if (turnIndex === 1) {
        return sseResponse([
          { type: 'tool', id: 'step-1', name: 'create_draft', args: { kind: 'pages', name: 'home' } },
          { type: 'tool_result', id: 'step-1', name: 'create_draft', ok: true, text: '{"ok":true,"draftId":"draft-v1"}' },
          { type: 'text', delta: 'Created first draft v1.' },
          { type: 'done', usage: { cost: 0.01 } },
        ]);
      }
      if (turnIndex === 2) {
        return sseResponse([
          { type: 'tool', id: 'step-2', name: 'create_draft', args: { kind: 'pages', name: 'home' } },
          { type: 'tool_result', id: 'step-2', name: 'create_draft', ok: true, text: '{"ok":true,"draftId":"draft-v2"}' },
          { type: 'text', delta: 'Created second draft v2.' },
          { type: 'done', usage: { cost: 0.01 } },
        ]);
      }
      if (turnIndex === 3) {
        return Response.json({ error: { message: 'temporary model error' } }, { status: 503 });
      }
      return sseResponse([
        { type: 'text', delta: 'Recovered after retry.' },
        { type: 'done', usage: { cost: 0.01 } },
      ]);
    };
    root = app.createRoot(document.getElementById('root'));
  });

  afterEach(async () => {
    await app.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
  });

  afterAll(() => {
    dom?.window.close();
    for (const key of ['__assistantDi', 'IS_REACT_ACT_ENVIRONMENT']) delete globalThis[key];
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function sendPrompt(text) {
    const input = document.querySelector('[data-test-id="assistant-input"]');
    await app.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await app.act(async () => {
      document.querySelector('[data-test-id="assistant-send"]').click();
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!document.querySelector('[data-test-id="assistant-panel"]')?.hasAttribute('data-working')) break;
      await app.act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
  }

  it('@ui:workbench.assistant.feed-and-playground opens in Feed mode by default, pins earlier step cards against later turns, switches Feed/Playground with shared thread, and retries errors', async () => {
    await app.act(async () => {
      root.render(app.createElement(app.AssistantPanel, {
        host: { assistant: '/api/assistant', conversations: true },
      }));
    });

    const panel = () => document.querySelector('[data-test-id="assistant-panel"]');
    expect(panel()?.getAttribute('data-mode')).toBe('feed');
    expect(document.querySelector('[data-test-id="assistant-stage"]')).toBeNull();
    expect(document.querySelector('[data-test-id="assistant-fold"]')).toBeNull();
    expect(document.querySelector('[data-test-id="assistant-close"]')).toBeNull();

    // Turn 1: creates draft-v1 inline card without navigating away
    await sendPrompt('Create v1 draft');
    let cards = [...document.querySelectorAll('[data-test-id="assistant-feed-card"]')];
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-pinned-draft')).toBe('draft-v1');
    expect(navigatedTo, 'assistant actions never navigate user out of feed').toEqual([]);

    // Turn 2: creates draft-v2 inline card — card 1 remains pinned to draft-v1 and offers Open latest
    await sendPrompt('Create v2 draft');
    cards = [...document.querySelectorAll('[data-test-id="assistant-feed-card"]')];
    expect(cards).toHaveLength(2);
    expect(cards[0].getAttribute('data-pinned-draft')).toBe('draft-v1');
    expect(cards[1].getAttribute('data-pinned-draft')).toBe('draft-v2');
    expect(cards[0].querySelector('[data-test-id="assistant-feed-open-latest"]')).toBeTruthy();
    expect(cards[1].querySelector('[data-test-id="assistant-feed-open-latest"]')).toBeNull();
    expect(navigatedTo).toEqual([]);

    // User clicks Open in editor on card 1 -> opens draft-v1 explicitly
    await app.act(async () => {
      cards[0].querySelector('[data-test-id="assistant-feed-open-editor"]').click();
    });
    expect(navigatedTo).toEqual(['/workbench/pages/home?draft=draft-v1']);

    // Turn 3 fails -> shows Retry button -> Retry recovers in same thread
    await sendPrompt('Trigger error');
    expect(document.querySelector('[data-test-id="assistant-error"]')?.textContent).toContain('temporary model error');
    await app.act(async () => {
      document.querySelector('[data-test-id="assistant-retry"]').click();
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!panel()?.hasAttribute('data-working')) break;
      await app.act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    expect(document.body.textContent).toContain('Recovered after retry.');

    // Toggle to Playground and back to Feed — shared thread stays intact
    await app.act(async () => {
      document.querySelector('[data-test-id="assistant-mode-playground"]').click();
    });
    expect(panel()?.getAttribute('data-mode')).toBe('playground');
    expect(document.querySelector('[data-test-id="assistant-stage"]')).toBeTruthy();
    expect(document.body.textContent).toContain('Created first draft v1.');
    expect(document.body.textContent).toContain('Recovered after retry.');

    await app.act(async () => {
      document.querySelector('[data-test-id="assistant-mode-feed"]').click();
    });
    expect(panel()?.getAttribute('data-mode')).toBe('feed');
    expect(document.querySelector('[data-test-id="assistant-stage"]')).toBeNull();
    expect(document.querySelectorAll('[data-test-id="assistant-feed-card"]')).toHaveLength(2);
  });
});
