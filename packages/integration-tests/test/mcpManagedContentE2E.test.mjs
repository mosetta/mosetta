// The public MCP tools must carry the managed target to the real editor actions, not a fake action fixture.
// Covered actions:
//   @action:editor.mcp.endpoint @action:editor.tools.read.list @action:editor.tools.read.read
//   @action:editor.tools.write.create-draft @action:editor.tools.write.edit
//   @action:editor.tools.write.publish @action:editor.tools.write.discard @action:editor.tools.write.save
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { McpContentToolset, McpSiteCaller } from '../../mcp/src/mcp';
import { nodeBinding } from './harness/buildBinding.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';
import { freePort } from './harness/freePort.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'editorapp');

describe('public MCP managed content through the real dev worker', () => {
  let dev = null;
  let session = null;
  let contentRoot = '';
  let tools = [];
  const site = 'editorapp';
  const disk = (...segments) => path.join(contentRoot, ...segments);
  const revision = (name, rev) => fs.readFileSync(disk('pages', name, 'versions', `${rev}.json`), 'utf8');

  async function command(action, input) {
    const response = await session.fetch('/__mosetta__/content/commands', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }),
    });
    const body = await response.json();
    expect(response.status, `${action}: ${JSON.stringify(body)}`).toBe(200);
    expect(body.ok, `${action}: ${JSON.stringify(body)}`).toBe(true);
    return body;
  }

  async function seed(name) {
    const page = { id: 'root', reference: '@fixture/editorapp@0.0.1/main/component', pattern: `/${name}`, children: [], meta: { title: 'Original revision' } };
    const created = await command('create', { kind: 'pages', name, scopeId: 'common', document: page });
    await command('publish', { target: created.target, draftId: created.draftId });
    return { page, target: Object.freeze({ ...created.target }) };
  }

  function call(name, args) {
    const tool = tools.find((tool) => tool.name === name);
    expect(tool, `public tool ${name}`).toBeDefined();
    return tool.call({ site, ...args });
  }

  function contentBytes() {
    const files = {};
    function visit(relative) {
      if (!fs.existsSync(disk(relative))) return;
      for (const entry of fs.readdirSync(disk(relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const key = path.join(relative, entry.name);
        if (entry.isDirectory()) visit(key);
        else files[key] = fs.readFileSync(disk(key)).toString('base64');
      }
    }
    for (const kind of ['pages', 'prefabs', 'endpoints']) visit(kind);
    return files;
  }

  beforeAll(async () => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-mcp-managed-'));
    dev = await startDev({ ...nodeBinding, root, port: await freePort(), contentRoot, typecheck: false });
    session = await devEditorSession(dev);
    const described = await (await session.fetch('/__mosetta__/project')).json();
    expect(described.signedIn).toMatchObject({ via: 'local', login: 'Developer' });
    expect(described.may).toContainEqual({ projectId: 'dev', permission: '*', scopeId: 'common' });
    const contentModule = McpSiteCaller.latestEditorContent(`${dev.origin}/`);
    expect(await contentModule(), 'the actual public catalog selects the editor content module').toMatch(/^@mosetta\/editor@[^/]+\/content\/server$/);
    tools = McpContentToolset.forReach({
      projectsDomain: 'mcp.test',
      async sitesOf() { throw new Error('This content lifecycle does not need a membership fixture.'); },
      contentModule,
      async fetch(request) {
        const url = new URL(request.url);
        expect(url.origin).toBe(`https://${site}.mcp.test`);
        // Only the transport address changes: the real dev session and worker authorize every action.
        const response = await session.fetch(new Request(new URL(`${url.pathname}${url.search}`, dev.origin), request));
        if (url.pathname.startsWith('/api/server-action/')) {
          expect(response.status, `${url.pathname}: ${await response.clone().text()}`).toBe(200);
        }
        return response;
      },
    }, described.signedIn, {}).tools();
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    if (contentRoot) fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('reads the managed target, forks the requested revision, edits and publishes without changing old bytes', async () => {
    const name = 'roundtrip';
    const { page, target } = await seed(name);
    const second = await command('fork', { target, source: { revision: 1 } });
    await command('save', { target, draftId: second.draftId, document: { ...page, pattern: '/current', meta: { title: 'Current revision' }, seq: 2 } });
    await command('publish', { target, draftId: second.draftId });
    const original = [revision(name, 1), revision(name, 2)];

    const read = await call('read_page', { name, rev: 1, format: 'full' });
    expect(read).toMatchObject({ name, target, rev: 1, live: false, page });
    const opened = await call('create_draft', { name, target: read.target, fromRev: read.rev });
    expect(opened).toMatchObject({ name, target, draftId: expect.any(String) });
    const draft = await call('read_page', { name, draftId: opened.draftId, format: 'full' });
    expect(draft).toMatchObject({ target, seq: 1, page });
    const edited = await call('edit_draft', { name, target: draft.target, draftId: opened.draftId, seq: draft.seq, ops: [{ op: 'meta', meta: { title: 'Published through MCP' } }] });
    expect(edited).toMatchObject({ target, seq: 2 });
    const published = await call('publish_page', { name, target: draft.target, draftId: opened.draftId });
    expect(published).toEqual({ name, target, live: 3 });
    expect(await call('read_page', { name, format: 'full' })).toMatchObject({ target, rev: 3, live: true, page: { pattern: page.pattern, meta: { title: 'Published through MCP' } } });
    expect([revision(name, 1), revision(name, 2)]).toEqual(original);
    expect(fs.readdirSync(disk('pages', name, 'drafts'))).toEqual([]);
  });

  it('rejects missing and malformed targets on every mutation without changing content bytes', async () => {
    const name = 'invalid';
    const { target } = await seed(name);
    const opened = await call('create_draft', { name, target, fromRev: 1 });
    const draft = await call('read_page', { name, draftId: opened.draftId, format: 'full' });
    const mutations = [
      ['create_draft', { name, fromRev: 1 }],
      ['edit_draft', { name, draftId: opened.draftId, seq: draft.seq, ops: [{ op: 'meta', meta: { title: 'Must not save' } }] }],
      ['publish_page', { name, draftId: opened.draftId }],
    ];
    for (const [tool, args] of mutations) {
      for (const invalid of [undefined, { ...target, accessVersion: 0 }, { resourceId: target.resourceId, accessVersion: target.accessVersion }]) {
        const before = contentBytes();
        await expect(call(tool, { ...args, ...(invalid === undefined ? {} : { target: invalid }) })).rejects.toThrow(/target/i);
        expect(contentBytes(), `${tool} must not write for an invalid target`).toEqual(before);
      }
    }
  });

  it('refuses a stale managed target and stale draft sequence while keeping the saved draft and revisions exact', async () => {
    const name = 'stale';
    const { target } = await seed(name);
    const opened = await call('create_draft', { name, target, fromRev: 1 });
    const draft = await call('read_page', { name, draftId: opened.draftId, format: 'full' });
    await call('edit_draft', { name, target, draftId: opened.draftId, seq: draft.seq, ops: [{ op: 'meta', meta: { title: 'Saved once' } }] });
    const stale = { ...target, accessVersion: target.accessVersion + 1 };
    const mutations = [
      ['create_draft', { name, target: stale, fromRev: 1 }],
      ['edit_draft', { name, target: stale, draftId: opened.draftId, seq: draft.seq + 1, ops: [{ op: 'meta', meta: { title: 'Must not save' } }] }],
      ['publish_page', { name, target: stale, draftId: opened.draftId }],
      ['edit_draft', { name, target, draftId: opened.draftId, seq: draft.seq, ops: [{ op: 'meta', meta: { title: 'Must not overwrite' } }] }],
    ];
    for (const [tool, args] of mutations) {
      const before = contentBytes();
      await expect(call(tool, args)).rejects.toThrow(/CONFLICT/i);
      expect(contentBytes(), `${tool} must not write over stale state`).toEqual(before);
    }
    expect(await call('read_page', { name, draftId: opened.draftId, format: 'full' })).toMatchObject({ target, seq: draft.seq + 1, page: { meta: { title: 'Saved once' } } });
  });
});
