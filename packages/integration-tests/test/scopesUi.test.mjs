// Render the real scope screens and Composer against the real authorization/controller/storage.
// Only navigation is a test port; requests still pass through the production scope controller.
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

describe('scope screens with the project registry', () => {
  let tmp;
  let dom;
  let app;
  let root;
  let registry;
  let project;
  let owner;
  let actor;
  let gatePost;
  let savedFetch;
  const moves = [];
  const posts = [];
  const lists = [];
  const statuses = [];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-scopes-ui-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://site.test/workbench/scopes', pretendToBeVisual: true });
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
    globalThis.__scopeMoves = moves;
    const built = await esbuild.build({
      stdin: { contents: `
        export { ScopesView, ScopePage, ScopePicker } from '${source}/../node_modules/@mosetta/editor/tiles/content/scopesView.tsx';
        export { createRoot } from 'react-dom/client';
        export { act, createElement } from 'react';
        export { windowEvents } from '@mosetta/runtime/dom';
        export { MemoryRegistry, ProjectScopeRegistry } from '${source}/tenancy/src/tenancy.ts';
        export { handleScopes } from '${source}/host-platform/src/host-platform.ts';
        export { SITE_PERMISSIONS } from '${source}/content/src/permissionCatalogue.ts';
        export { DiContainer } from '${source}/di/src/di.ts';
      `, resolveDir: here, loader: 'tsx' }, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
      loader: { '.css': 'empty' }, tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', experimentalDecorators: true } },
      alias: { react: path.join(modules, 'react'), 'react-dom': path.join(modules, 'react-dom'), scheduler: path.join(modules, 'scheduler'), '@mosetta/ui': path.join(source, 'ui/src/ui.ts'), '@mosetta/ui/composer.css': path.join(source, 'ui/css/composer.css'), '@mosetta/ui/select.css': path.join(source, 'ui/css/select.css'), '@mosetta/ui/dialog.css': path.join(source, 'ui/css/dialog.css') },
      plugins: [{ name: 'navigation-port', setup(build) {
        build.onResolve({ filter: /^@mosetta\/react(?:\/internal)?$/ }, () => ({ path: 'navigation', namespace: 'test' }));
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
          import { createElement } from '${path.join(modules, 'react/index.js')}';
          export const Link = (props) => createElement('a', props);
          export const useDi = () => globalThis.__scopeDi;
          export const useRoute = () => ({ search: window.location.search, path: window.location.pathname, pattern: globalThis.__scopePattern ?? null });
          export const useRouter = () => ({ navigate: async (href) => { globalThis.__scopeMoves.push(href); return true; } });
          export const useIsPreviewMode = () => false;
        `, loader: 'js', resolveDir: here }));
      } }],
    });
    const output = path.join(tmp, 'scope-ui.mjs');
    fs.writeFileSync(output, built.outputFiles[0].text);
    app = await import(pathToFileURL(output).href);
    savedFetch = globalThis.fetch;
  }, 120_000);

  beforeEach(async () => {
    globalThis.__scopeDi = new app.DiContainer();
    moves.length = 0;
    globalThis.__scopePattern = null;
    posts.length = 0;
    lists.length = 0;
    statuses.length = 0;
    gatePost = null;
    registry = new app.MemoryRegistry();
    owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'scope-ui', owner });
    project = made.project.id;
    actor = { userId: owner.id };
    globalThis.fetch = async (input, init = {}) => {
      if (input === '/__mosetta__/project') return Response.json({ host: 'site.test', capabilities: { scopes: '/__mosetta__/scopes' } });
      const request = new Request(new URL(input, 'https://site.test'), init);
      if (request.method === 'POST') {
        posts.push(await request.clone().json());
        if (gatePost) await gatePost;
      }
      const here = { state: () => registry.roleState(project), scopes: () => registry.scopes(project), permissions: () => Promise.resolve(app.SITE_PERMISSIONS),
        change: (revision, who, change, operations) => new app.ProjectScopeRegistry(registry, operations).change(project, revision, who, change) };
      const response = await app.handleScopes(request, here, actor);
      if (request.method === 'GET') lists.push(await response.clone().json());
      else statuses.push(response.status);
      return response;
    };
    dom.window.history.replaceState({}, '', '/workbench/scopes');
    root = app.createRoot(document.getElementById('root'));
  });

  afterEach(async () => {
    await app.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
  });
  afterAll(() => {
    dom?.window.close();
    delete globalThis.__scopeDi;
    delete globalThis.__scopeMoves;
    delete globalThis.__scopePattern;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function render(Component, props = {}) {
    await app.act(async () => {
      root.render(app.createElement(Component, props));
    });
  }
  async function name(value) {
    await app.act(async () => {
      const input = document.querySelector('[data-test-id="scope-title"]');
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }
  async function submit() {
    await app.act(async () => document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
  }

  it('lists scope table rows, disables delete on common, and deletes empty scopes via ConfirmDialog', async () => {
    await registry.createScope(project, { title: 'Blog', description: 'News and posts' });
    await render(app.ScopesView);
    expect(document.querySelectorAll('[data-test-id="scope-row"]')).toHaveLength(2);
    const commonRow = document.querySelector('[data-test-id="scope-row"][data-scope-id="common"]');
    expect(commonRow.querySelector('[data-test-id="scope-delete"]').disabled).toBe(true);
    const blog = [...document.querySelectorAll('[data-test-id="scope-row"]')].find((row) => row.textContent.includes('Blog'));
    expect(blog.textContent).toContain('News and posts');
    expect(blog.querySelector('[data-test-id="scope-settings"]').getAttribute('href')).toBe(`/workbench/scopes/${blog.dataset.scopeId}`);
    expect(document.querySelector('[data-test-id="scope-create"]').getAttribute('href')).toBe('/workbench/scopes/new');
    const delBtn = blog.querySelector('[data-test-id="scope-delete"]');
    expect(delBtn.disabled).toBe(false);
    await app.act(async () => delBtn.click());
    expect(document.querySelector('[data-test-id="scope-delete-dialog"]')).not.toBeNull();
    await app.act(async () => document.querySelector('[data-test-id="scope-delete-dialog-confirm"]').click());
    expect((await registry.scopes(project)).map((s) => s.id)).toEqual(['common']);
  });

  it('keeps scope links under a custom workbench base', async () => {
    dom.window.history.replaceState({}, '', '/manage/editor/scopes');
    globalThis.__scopePattern = '/manage/editor/{kind}';
    await render(app.ScopesView);
    expect(document.querySelector('[data-test-id="scope-create"]').getAttribute('href')).toBe('/manage/editor/scopes/new');
    expect(document.querySelector('[data-test-id="scope-row"] [data-test-id="scope-settings"]').getAttribute('href')).toBe('/manage/editor/scopes/common');
    dom.window.history.replaceState({}, '', '/manage/editor/scopes/common');
    globalThis.__scopePattern = '/manage/editor/{kind}/{name}';
    await render(app.ScopePage, { id: 'common' });
    expect(document.querySelector('a.wb-back').getAttribute('href')).toBe('/manage/editor/scopes');
  });

  it('creates a scope once, freezes the form, and keeps the selected scope independent', async () => {
    dom.window.history.replaceState({}, '', '/workbench/scopes/new?scope=common');
    await render(app.ScopePage, { id: 'new' });
    await name('Blog');
    let release;
    gatePost = new Promise((resolve) => { release = resolve; });
    await submit();
    expect(document.querySelector('[data-frozen="true"]')).not.toBeNull();
    await submit();
    expect(posts).toHaveLength(1);
    await app.act(async () => { release(); });
    expect((await registry.scopes(project)).map((scope) => scope.title)).toEqual(['Common', 'Blog']);
    expect((await registry.members(project)).map((member) => member.roleId)).toEqual(['owner']);
    expect(moves.at(-1)).toMatch(/^\/workbench\/scopes\/s_/);
    expect(document.querySelector('[data-frozen]')).toBeNull();
  });

  it('requires an explicit reload after a conflicting form and applies the new revision', async () => {
    await render(app.ScopePage, { id: 'common' });
    await name('Local tab');
    await registry.updateScope(project, 'common', 1, { title: 'Other tab' });
    await submit();
    expect(document.querySelector('[role="alert"]').textContent).toContain('Reload');
    expect(document.querySelector('[data-test-id="scope-save"]').disabled).toBe(true);
    expect((await registry.scope(project, 'common')).title).toBe('Other tab');
    await app.act(async () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Reload current settings').click());
    expect(document.querySelector('[data-test-id="scope-title"]').value).toBe('Other tab');
    await name('Final title');
    await submit();
    expect((await registry.scope(project, 'common')).title).toBe('Final title');
    expect(posts.at(-1).change.scopeRevision).toBe(2);
  });

  it.each(['scope settings', 'access'])('keeps an open form pinned after external %s changes and background discovery', async (changed) => {
    await render(app.ScopePage, { id: 'common' });
    const baseline = (await registry.roleState(project)).revision;
    await name('Local draft');
    if (changed === 'scope settings') {
      const updated = await registry.updateScope(project, 'common', 1, { title: 'Other tab', description: 'Reviewed elsewhere' });
      expect(updated.ok).toBe(true);
    } else {
      const updated = await registry.changeRoles(project, baseline, actor, { do: 'define', role: {
        projectId: project, id: 'reviewer', title: 'Reviewer', includes: [], allowances: [{ permission: 'content.read', scopeId: 'common' }],
      } }, app.SITE_PERMISSIONS);
      expect(updated.ok).toBe(true);
    }
    const current = await registry.scope(project, 'common');
    const accessRevision = (await registry.roleState(project)).revision;
    await app.act(async () => app.windowEvents.emit('mosetta:scopes-changed', undefined));
    expect(lists.at(-1).revision).toBe(accessRevision);
    expect(document.querySelector('[data-test-id="scope-title"]').value).toBe('Local draft');
    expect(document.querySelector('textarea').value).toBe('');
    await submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].revision).toBe(baseline);
    expect(posts[0].change.scopeRevision).toBe(1);
    expect(statuses).toEqual([409]);
    expect(document.querySelector('[role="alert"]').textContent).toContain('Reload');
    expect(document.querySelector('[data-test-id="scope-save"]').disabled).toBe(true);
    expect(await registry.scope(project, 'common')).toEqual(current);
    await submit();
    expect(posts).toHaveLength(1);

    await app.act(async () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Reload current settings').click());
    expect(document.querySelector('[data-test-id="scope-title"]').value).toBe(current.title);
    expect(document.querySelector('textarea').value).toBe(current.description);
    await name('Reviewed local draft');
    await submit();
    expect(statuses).toEqual([409, 200]);
    expect(posts.at(-1).revision).toBe(accessRevision);
    expect(posts.at(-1).change.scopeRevision).toBe(current.revision);
    expect((await registry.scope(project, 'common')).title).toBe('Reviewed local draft');
    expect((await registry.scope(project, 'common')).description).toBe(current.description);
  });

  it('keeps a bounded owner key read-only and never silently replaces an unavailable selection', async () => {
    actor = { userId: owner.id, ceiling: [{ projectId: project, permission: 'content.read', scopeId: 'common' }] };
    dom.window.history.replaceState({}, '', '/workbench/scopes/common?scope=missing');
    await render(app.ScopePage, { id: 'common' });
    expect(document.querySelector('[data-test-id="scope-title"]').disabled).toBe(true);
    expect(document.querySelector('[data-test-id="scope-save"]')).toBeNull();
    await render(app.ScopePicker);
    const select = document.querySelector('[data-select-trigger]');
    expect(select.getAttribute('data-value')).toBe('missing');
    expect(select.textContent).toBe('Unavailable scope');
    expect(posts).toHaveLength(0);
    expect(moves).toHaveLength(0);
  });
});
