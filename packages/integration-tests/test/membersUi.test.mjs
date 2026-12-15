// Real access screens, controller, policy and registry; only browser navigation is a test port.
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

describe('people and role pages with current project authority', () => {
  let tmp, dom, app, root, registry, project, owner, bob, actor, gatePost, savedFetch;
  const moves = [];
  const posts = [];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-members-ui-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://site.test/workbench/roles', pretendToBeVisual: true });
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
    globalThis.__memberMoves = moves;
    const built = await esbuild.build({
      stdin: { contents: `
        export { RolesView, RolePage } from '${source}/../node_modules/@mosetta/editor/tiles/workbenchHome/rolesView.tsx';
        export { PeopleView, PersonPage } from '${source}/../node_modules/@mosetta/editor/tiles/workbenchHome/peopleView.tsx';
        export { createRoot } from 'react-dom/client';
        export { act, createElement } from 'react';
        export { windowEvents } from '@mosetta/runtime/dom';
        export { MemoryRegistry } from '${source}/tenancy/src/tenancy.ts';
        export { handleMembers } from '${source}/host-platform/src/host-platform.ts';
        export { SITE_PERMISSIONS } from '${source}/content/src/permissionCatalogue.ts';
        export { DiContainer } from '${source}/di/src/di.ts';
      `, resolveDir: here, loader: 'tsx' }, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
      loader: { '.css': 'empty' }, tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', experimentalDecorators: true } },
      alias: { react: path.join(modules, 'react'), 'react-dom': path.join(modules, 'react-dom'), scheduler: path.join(modules, 'scheduler') },
      plugins: [{ name: 'navigation-port', setup(build) {
        build.onResolve({ filter: /^@mosetta\/react(?:\/internal)?$/ }, () => ({ path: 'navigation', namespace: 'test' }));
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
          import { createElement } from '${path.join(modules, 'react/index.js')}';
          export const Link = (props) => createElement('a', props);
          export const useDi = () => globalThis.__memberDi;
          export const useRoute = () => ({ search: window.location.search, path: window.location.pathname, pattern: globalThis.__memberPattern ?? null });
          export const useRouter = () => ({ navigate: async (href) => { globalThis.__memberMoves.push(href); return true; } });
          export const useIsPreviewMode = () => false;
        `, loader: 'js', resolveDir: here }));
      } }],
    });
    const output = path.join(tmp, 'members-ui.mjs');
    fs.writeFileSync(output, built.outputFiles[0].text);
    app = await import(pathToFileURL(output).href);
    savedFetch = globalThis.fetch;
  }, 60_000);

  async function change(command) {
    const state = await registry.roleState(project);
    const result = await registry.changeRoles(project, state.revision, { userId: owner.id }, command, app.SITE_PERMISSIONS);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result;
  }
  async function define(id = 'reviewer', title = 'Reviewer') {
    return change({ do: 'define', role: { projectId: project, id, title, includes: [], allowances: [{ permission: 'content.read', scopeId: 'common' }] } });
  }

  beforeEach(async () => {
    globalThis.__memberDi = new app.DiContainer();
    globalThis.__memberPattern = null;
    moves.length = 0;
    posts.length = 0;
    gatePost = null;
    registry = new app.MemoryRegistry();
    owner = await registry.signIn({ issuer: 'test', subject: 'owner', login: 'Owner' });
    bob = await registry.signIn({ issuer: 'test', subject: 'bob', login: 'Bob' });
    await registry.setProjectLimit(owner, 1);
    const made = await registry.create({ subdomain: 'members-ui', owner });
    project = made.project.id;
    actor = { userId: owner.id };
    globalThis.fetch = async (input, init = {}) => {
      if (input === '/__mosetta__/project') return Response.json({ host: 'site.test', capabilities: { members: '/__mosetta__/members' } });
      const request = new Request(new URL(input, 'https://site.test'), init);
      if (request.method === 'POST') {
        posts.push(await request.clone().json());
        if (gatePost) await gatePost;
      }
      const here = { state: () => registry.roleState(project), members: () => registry.members(project), scopes: () => registry.scopes(project),
        permissions: () => Promise.resolve(app.SITE_PERMISSIONS), change: (revision, who, command, operations) => registry.changeRoles(project, revision, who, command, operations) };
      return app.handleMembers(request, here, actor);
    };
    dom.window.history.replaceState({}, '', '/workbench/roles');
    root = app.createRoot(document.getElementById('root'));
  });
  afterEach(async () => {
    await app.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
  });
  afterAll(() => {
    dom?.window.close();
    for (const name of ['__memberDi', '__memberMoves', '__memberPattern', 'IS_REACT_ACT_ENVIRONMENT']) delete globalThis[name];
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function render(Component, props = {}) { await app.act(async () => root.render(app.createElement(Component, props))); }
  async function fill(label, value) {
    const input = document.querySelector(`[aria-label="${label}"]`);
    if (input?.getAttribute('role') === 'combobox') {
      await app.act(async () => {
        input.click();
      });
      await app.act(async () => {
        const option = [...document.querySelectorAll('[data-select-menu] [role="option"]')]
          .find((el) => el.getAttribute('data-value') === value);
        expect(option, `${label} option ${value}`).toBeTruthy();
        option.click();
      });
      return;
    }
    await app.act(async () => {
      const prototype = dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }
  async function click(text) {
    await app.act(async () => {
      const button = [...document.querySelectorAll('button')].find((one) => one.textContent === text);
      expect(button, text).toBeTruthy();
      button.click();
    });
  }
  async function submit() { await app.act(async () => document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))); }

  it('creates a scoped role without granting the creator that role and preserves a custom workbench base', async () => {
    const scope = await registry.createScope(project, { title: 'Blog' });
    dom.window.history.replaceState({}, '', `/manage/editor/roles/new?scope=${scope.scope.id}`);
    globalThis.__memberPattern = '/manage/editor/{kind}/{name}';
    await render(app.RolePage, { id: 'new' });
    expect(document.querySelector('a.wb-back').getAttribute('href')).toBe(`/manage/editor/roles?scope=${scope.scope.id}`);
    await fill('Role title', 'Blog Reviewer');
    await fill('Operation', 'content.read');
    await fill('Capability scope', scope.scope.id);
    await click('Add capability');
    await submit();
    const role = (await registry.roles(project)).find((one) => one.title === 'Blog Reviewer');
    expect(role.allowances).toEqual([{ permission: 'content.read', scopeId: scope.scope.id }]);
    expect((await registry.members(project)).map((one) => one.roleId)).toEqual(['owner']);
    expect(moves).toEqual([`/manage/editor/roles/${role.id}?scope=${scope.scope.id}`]);
    expect(posts[0].change.role).not.toHaveProperty('where');
  });

  it('assigns a whole role to a person without asking for another scope', async () => {
    await define();
    await change({ do: 'assign', userId: bob.id, roleId: 'editor' });
    const selected = await registry.createScope(project, { title: 'Different selection' });
    dom.window.history.replaceState({}, '', `/workbench/people/${bob.id}?scope=${selected.scope.id}`);
    await render(app.PersonPage, { id: bob.id });
    expect(document.querySelector('[aria-label="Capability scope"]')).toBeNull();
    await fill('Role to assign', 'reviewer');
    await submit();
    expect(posts).toHaveLength(1);
    expect(posts[0].change).toEqual({ do: 'assign', userId: bob.id, roleId: 'reviewer' });
    expect((await registry.members(project)).filter((one) => one.user.id === bob.id).map((one) => one.roleId).sort()).toEqual(['editor', 'reviewer']);
  });

  it('previews inherited capabilities and prevents saving a circular role inclusion', async () => {
    await define();
    const blog = await registry.createScope(project, { title: 'Blog' });
    await change({ do: 'define', role: { projectId: project, id: 'publisher', title: 'Publisher', includes: ['reviewer'],
      allowances: [{ permission: 'content.publish', scopeId: blog.scope.id }] } });
    await change({ do: 'define', role: { projectId: project, id: 'lead', title: 'Lead', includes: ['publisher'], allowances: [] } });
    await render(app.RolePage, { id: 'publisher' });
    const preview = () => [...document.querySelectorAll('h2')].find((heading) => heading.textContent === 'Resulting capabilities').parentElement;
    expect([...preview().querySelectorAll('li')].map((item) => item.textContent).sort()).toEqual(['Publish content\u00A0·\u00A0Blog', 'Read content\u00A0·\u00A0Common']);
    const include = async (title) => app.act(async () => [...document.querySelectorAll('fieldset label')]
      .find((label) => label.textContent === title).querySelector('input').click());
    await include('Lead');
    expect(preview().textContent).toContain('circular inclusions');
    expect(document.querySelector('button[type="submit"]').disabled).toBe(true);
    await submit();
    expect(posts).toHaveLength(0);
    expect((await registry.roles(project)).find((role) => role.id === 'publisher').includes).toEqual(['reviewer']);
    await include('Lead');
    expect(preview().textContent).toContain('Read content\u00A0·\u00A0Common');
    expect(document.querySelector('button[type="submit"]').disabled).toBe(false);
    await include('Reviewer');
    expect([...preview().querySelectorAll('li')].map((item) => item.textContent)).toEqual(['Publish content\u00A0·\u00A0Blog']);
    await submit();
    expect(posts).toHaveLength(1);
    expect((await registry.roles(project)).find((role) => role.id === 'publisher').includes).toEqual([]);
  });

  it('pins the displayed revision even after background discovery and requires explicit conflict review', async () => {
    await define();
    await render(app.RolePage, { id: 'reviewer' });
    const revision = (await registry.roleState(project)).revision;
    await fill('Role title', 'Our change');
    await define('reviewer', 'Other tab');
    await app.act(async () => app.windowEvents.emit('mosetta:members-changed', undefined));
    expect(document.querySelector('[aria-label="Role title"]').value).toBe('Our change');
    await submit();
    expect(posts[0].revision).toBe(revision);
    expect(document.querySelector('[role="alert"]').textContent).toContain('Reload');
    expect((await registry.roles(project)).find((one) => one.id === 'reviewer').title).toBe('Other tab');
    await submit();
    expect(posts).toHaveLength(1);
    await click('Reload current access');
    expect(document.querySelector('[aria-label="Role title"]').value).toBe('Other tab');
    await fill('Role title', 'Reviewed change');
    await submit();
    expect((await registry.roles(project)).find((one) => one.id === 'reviewer').title).toBe('Reviewed change');
  });

  it('shows references blocking deletion and refuses removal of the last human owner', async () => {
    await define();
    await change({ do: 'assign', userId: bob.id, roleId: 'reviewer' });
    await render(app.RolePage, { id: 'reviewer' });
    await click('Delete role');
    await app.act(async () => [...document.querySelectorAll('button')].filter((one) => one.textContent === 'Delete role').at(-1).click());
    expect(document.querySelector('[role="alert"]').textContent).toContain('assignments');
    expect(document.querySelector('section').textContent).toContain(bob.login);
    expect((await registry.roles(project)).some((one) => one.id === 'reviewer')).toBe(true);
    await render(app.PersonPage, { id: owner.id });
    await click('Revoke role');
    expect(document.querySelector('[role="alert"]').textContent).toContain('human');
    expect((await registry.members(project)).some((one) => one.user.id === owner.id && one.roleId === 'owner')).toBe(true);
  });

  it('keeps a bounded owner read-only and the protected Owner definition unchanged', async () => {
    actor = { userId: owner.id, ceiling: [{ projectId: project, permission: 'content.read', scopeId: 'common' }] };
    await render(app.RolePage, { id: 'owner' });
    expect(document.querySelector('[aria-label="Role title"]').disabled).toBe(true);
    expect([...document.querySelectorAll('button')].some((one) => one.textContent === 'Save role')).toBe(false);
    await render(app.PersonPage, { id: owner.id });
    expect(document.querySelector('form')).toBeNull();
    expect(posts).toHaveLength(0);
    const state = await registry.roleState(project);
    const denied = await app.handleMembers(new Request('https://site.test/__mosetta__/members', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: state.revision, change: { do: 'define', role: { projectId: project, id: 'new-role', title: 'Forbidden', includes: [], allowances: [] } } }) }),
    { change: (revision, who, command, operations) => registry.changeRoles(project, revision, who, command, operations), permissions: () => Promise.resolve(app.SITE_PERMISSIONS) }, actor);
    expect(denied.status).toBe(403);
  });

  it('submits a pending role save once even when the form is dispatched twice', async () => {
    let release;
    gatePost = new Promise((resolve) => { release = resolve; });
    await render(app.RolePage, { id: 'new' });
    await fill('Role title', 'Once');
    await app.act(async () => {
      for (let n = 0; n < 2; n++) document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(posts).toHaveLength(1);
    await app.act(async () => release());
    expect((await registry.roles(project)).filter((one) => one.title === 'Once')).toHaveLength(1);
  });
});
