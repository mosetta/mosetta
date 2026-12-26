// THE VPS PROFILE: an installation of mosetta with nothing of Cloudflare's — a site deployed by
// `mosetta deploy` into an S3-compatible store of its own, served by a host of its own
// (portable Layer 3 standalone host — no platform registry in it) with native Root identity and callback bindings.
// No D1, no R2 binding, no KV, no Secrets Store, no Workers AI. While this stays green, code
// written over mosetta has not grown into the platform or into Cloudflare:
//   - the site opens, rendered on the server;
//   - the host says what it keeps for the editor (secrets — no assistant; notes and conversations are the editor's own);
//   - its owner sets a secret on the host, and a server action of the site gets it — sealed in
//     the store, never there in the clear;
//   - an editor makes a page and publishes it with the editor's own content module, and the page
//     is served;
//   - an editor points an address of the site at a module's handler, and the handler answers it
//     whole — its status, its headers, a stream;
//   - an editor makes an MCP address of the site's actions, and an assistant calls them as the
//     person it signed in as — signed in on the host itself (OAuth: the person agrees on the
//     Root consent page, the program gets a signed pass with a frozen site ceiling).
// Pure Node.js runtime (`node:http` + `NodeProjectDatabase` + `NodeWorkerLoader`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { startS3Fake } from './harness/s3Fake.mjs';
import { startNodeIdentityHosts } from './harness/nodeIdentityHosts.mjs';
import { editorId } from './harness/editorVersion.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'vpssite');
const cli = path.resolve(here, '..', '..', 'cli', 'bin', 'mosetta.mjs');
const CONTENT = editorId('server', 'content');
const CONNECTOR = editorId('server', 'mcp');
const MEMORY = editorId('server', 'memory');
const VAULT = '@fixture/vpssite@0.0.1/vault/server';
// the CLI runs beside this process's own S3 store: never block the event loop on it
const run = promisify(execFile);


describe('the VPS profile: a host of its own, nothing of Cloudflare\'s', () => {
  const SESSION_SECRET = crypto.randomBytes(32).toString('base64');
  const SECRETS_KEY = crypto.randomBytes(32).toString('base64');
  let s3 = null;
  let tmp = '';
  let origin = '';
  let editor = '';
  let stranger = '';
  let identity = null;
  let rootEditor = '';
  let rootStranger = '';

  const ask = (pathname, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie, ...('origin' in headers || 'sec-fetch-site' in headers ? {} : { 'sec-fetch-site': 'same-origin' }) } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const act = async (module, action, input, cookie = editor) => {
    const res = await ask(`/api/server-action/${module}/${action}`, { method: 'POST', body: input, cookie });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-vps-'));
    s3 = await startS3Fake({ publicBuckets: ['code'] });
    const credentials = { accessKeyId: 'vps-key', secretAccessKey: crypto.randomBytes(24).toString('hex') };
    const s3Of = (bucket) => ({ transport: 's3', endpoint: `${s3.origin}/`, bucket, credentials });
    // the installation's stores, as its operator writes them: one file for deploy and for the host
    const registry = [
      { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${s3.origin}/code/` } },
      { name: 'cdn-upload', store: 'public-code', intent: 'read-write', connector: s3Of('code') },
      { name: 'private', store: 'private-code', intent: 'read-write', connector: s3Of('private') },
      { name: 'content', store: 'content', intent: 'read-write', connector: s3Of('site') },
    ];
    const registryFile = path.join(tmp, 'providers.json');
    fs.writeFileSync(registryFile, JSON.stringify(registry));

    // what an operator runs: build, then deploy the code and the content seed to the stores
    await run(process.execPath, [cli, 'build', '--root', root, '--no-typecheck']);
    await run(process.execPath, [cli, 'deploy', '--root', root, '--registry', registryFile, '--content']);

    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    const config = await startNodeIdentityHosts({
      people: ['octocat', 'somebody'],
      sites: [{ name: 'vps', projectId: 'site', owner: 'octocat', port, fixture: { root, contentSeeds: ['pages/home'] },
        text: { PROVIDERS: JSON.stringify(registry), SESSION_SECRET, SECRETS_KEY } }],
    });
    identity = config;
    editor = await config.sites.vps.cookieOf('octocat');
    stranger = await config.sites.vps.cookieOf('somebody');
    rootEditor = await config.cookieOf('octocat', config.rootOrigin);
    rootStranger = await config.cookieOf('somebody', config.rootOrigin);
  }, 240_000);

  afterAll(async () => {
    await identity?.close();
    await s3?.close();
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  it('the site opens, rendered on the server', async () => {
    const res = await ask('/', { headers: { accept: 'text/html' } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Served by a host of its own');
    expect(html).toContain('<title>A host of its own</title>');
  });

  it('the standalone host declares secrets; private service runtime is explicit and no assistant is built in', async () => {
    const described = await (await ask('/__mosetta__/project', { cookie: editor })).json();
    expect(described.signedIn).toEqual({ id: 'u_octocat', via: 'github', login: 'octocat' });
    expect(described.capabilities).toEqual({
      secrets: '/__mosetta__/secrets',
    });
    expect(described.capabilities, 'no private service runtime is injected into this standalone host').not.toHaveProperty('services');
  });

  it('the site\'s memory is the editor\'s own code: notes in its content, what it links and its journal in its own database', async () => {
    expect((await act(MEMORY, 'readNotes', {}, stranger)).status, 'not an editor').toBe(403);
    expect((await act(MEMORY, 'readNotes', {})).body).toEqual({ notes: null });
    const created = await act(MEMORY, 'writeNotes', { target: null, scopeId: 'common', text: 'A shop of stickers.', rev: 0 });
    expect(created.body).toMatchObject({ ok: true, rev: 1, target: { accessVersion: 1 } });
    const notes = await act(MEMORY, 'readNotes', {});
    expect(notes.body).toMatchObject({ notes: { text: 'A shop of stickers.', rev: 1, by: 'octocat', scopeId: 'common', target: created.body.target } });
    expect((await act(MEMORY, 'writeNotes', { target: created.body.target, text: 'A shop of stickers and mugs.', rev: 1 })).body).toMatchObject({ ok: true, rev: 2 });
    expect((await act(MEMORY, 'writeNotes', { target: created.body.target, text: 'stale', rev: 1 })).body).toMatchObject({ ok: false, code: 'CONFLICT' });
    const linked = await act(MEMORY, 'linkResource', { scopeId: 'common', link: { kind: 'web', url: 'https://acme.com/' } });
    expect(linked.body).toMatchObject({ ok: true, target: { accessVersion: 1 } });
    expect((await act(MEMORY, 'listResources', {})).body).toMatchObject({ resources: [{ id: linked.body.target.resourceId, target: linked.body.target, scopeId: 'common', link: { kind: 'web', url: 'https://acme.com/' }, href: 'https://acme.com/', title: 'acme.com', removable: true, addedBy: { login: 'octocat' } }] });
    expect((await act(MEMORY, 'addJournal', { scopeId: 'common', source: 'editor', action: 'publish_page', summary: 'published the page home' })).body).toMatchObject({ ok: true, target: { accessVersion: 1 } });
    expect((await act(MEMORY, 'readJournal', { limit: 5 })).body).toMatchObject({ entries: [{ by: { login: 'octocat' }, source: 'editor', summary: 'published the page home' }] });
    const kept = await act(MEMORY, 'keepConversation', { id: 'aaaaaaaa-1', title: 'First talk', state: { items: [{ said: 'hi' }], history: [] } });
    expect(kept.body).toMatchObject({ ok: true, conversations: [{ id: 'aaaaaaaa-1', title: 'First talk' }] });
    const ownHistory = await act(MEMORY, 'listConversations', {}, stranger);
    expect(ownHistory.status).toBe(200);
    expect(ownHistory.body).toEqual({ conversations: [] });
    expect((await act(MEMORY, 'readConversation', { id: 'aaaaaaaa-1' }, stranger)).body).toEqual({ conversation: null });
  });

  it('its owner sets a secret on the host; a server action of the site gets it; the store keeps it sealed', async () => {
    expect((await act(VAULT, 'peek', { name: 'MAIL_KEY' }, null)).body).toEqual({ value: null });
    expect((await ask('/__mosetta__/secrets', { method: 'PUT', body: { scope: '/', name: 'MAIL_KEY', value: 'k3y-from-the-owner', secret: true } })).status, 'nobody signed in').toBe(401);
    expect((await ask('/__mosetta__/secrets', { method: 'PUT', cookie: stranger, body: { scope: '/', name: 'MAIL_KEY', value: 'x', secret: true } })).status, 'not an editor').toBe(403);
    const set = await ask('/__mosetta__/secrets', { method: 'PUT', cookie: editor, body: { scope: '/@fixture/vpssite', name: 'MAIL_KEY', value: 'k3y-from-the-owner', secret: true } });
    expect(set.status).toBe(200);
    expect(JSON.stringify(await set.json()), 'a secret\'s value never comes back').not.toContain('k3y-from-the-owner');

    expect((await act(VAULT, 'peek', { name: 'MAIL_KEY' }, null)).body).toEqual({ value: 'k3y-from-the-owner' });
    const kept = s3.text('site', 'secrets/site.json');
    expect(kept, 'kept in the site\'s own store').toContain('MAIL_KEY');
    expect(kept, 'sealed').not.toContain('k3y-from-the-owner');
  });

  it('an editor makes a page and publishes it with the editor\'s content module; the page is served', async () => {
    const page = {
      id: 'about',
      reference: '@fixture/vpssite@0.0.1/main/component',
      pattern: '/about',
      ssr: true,
      children: [{ id: 'hi', reference: '@fixture/vpssite@0.0.1/greeting/component', settings: { text: 'Written in the editor' }, children: [] }],
    };
    expect((await act(CONTENT, 'createPage', { scopeId: 'common', name: 'about', page }, stranger)).status, 'not an editor').toBe(403);
    const created = await act(CONTENT, 'createPage', { scopeId: 'common', name: 'about', page });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
    const published = await act(CONTENT, 'publishPage', { target: created.body.target, name: 'about', draftId: created.body.draftId });
    expect(published.body, JSON.stringify(published.body)).toMatchObject({ ok: true, live: 1 });
    const manifest = JSON.parse(s3.text('site', 'manifest.json'));
    const aboutRoute = manifest.routes.find((r) => r.name === 'about' && r.rev === 1);
    expect(aboutRoute, 'the page is in the site\'s manifest').toMatchObject({ pattern: '/about', name: 'about', rev: 1 });
    expect(s3.keys('site', 'blobs/'), 'the immutable blob is in the site\'s own store').toContain(aboutRoute.blob);

    const res = await ask('/about', { headers: { accept: 'text/html' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Written in the editor');
  });

  it('the site\'s icon is its own: an editor sets it, every page wears it, the site serves it — on a host with nothing of a platform\'s', async () => {
    const SVG = '<svg viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#123"/></svg>';
    const described = async () => (await (await ask('/__mosetta__/project', { cookie: editor })).json()).icon;
    expect(await described(), 'none of its own at first').toBeNull();
    expect((await act(CONTENT, 'toolSetSiteIcon', { svg: SVG }, null)).status, 'an editor\'s').not.toBe(200);
    const refused = await act(CONTENT, 'toolSetSiteIcon', { svg: '<svg onload="x"></svg>' });
    expect(refused.body, 'shapes only').toMatchObject({ ok: false, code: 'MEDIA' });
    const set = await act(CONTENT, 'toolSetSiteIcon', { svg: SVG });
    expect(set.body, JSON.stringify(set.body)).toMatchObject({ ok: true, icon: expect.stringMatching(/^\/favicon\.ico\?i=[0-9a-f]{12}$/) });
    const address = set.body.icon;
    expect(await described()).toBe(address);
    expect(s3.keys('site', 'icons/'), 'kept in the site\'s own content').toContain(`icons/${address.slice(-12)}.json`);
    expect(JSON.parse(s3.text('site', 'manifest.json')).icon).toEqual({ tag: address.slice(-12), type: 'image/svg+xml' });
    const served = await ask(address);
    expect([served.status, served.headers.get('content-type')]).toEqual([200, 'image/svg+xml']);
    expect(await served.text()).toBe(SVG.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'));
    const page = await (await ask('/about', { headers: { accept: 'text/html' } })).text();
    expect(page.includes(`rel="icon" href="${address}"`), 'the page wears it').toBe(true);
    expect((await act(MEMORY, 'addJournal', { scopeId: 'common', source: 'editor', action: 'set_site_icon', summary: 'set the site\'s icon' })).body).toMatchObject({ ok: true });
    const journal = await act(MEMORY, 'readJournal', {});
    expect(journal.body.entries.map((e) => e.summary)).toContain('set the site\'s icon');
    expect((await act(CONTENT, 'toolSetSiteIcon', { remove: true })).body).toMatchObject({ ok: true, icon: null });
    expect(await described()).toBeNull();
    expect(s3.keys('site', 'icons/')).toContain(`icons/${address.slice(-12)}.json`);
    expect(JSON.parse(s3.text('site', 'manifest.json')).icon, 'the typed Root command clears the pointer in manifest.json').toBeNull();
    expect((await (await ask('/about', { headers: { accept: 'text/html' } })).text()).includes(`rel="icon" href="${address}"`), 'no page wears it any more').toBe(false);
  });

  const mcp = async (body, cookie = editor, path = '/mcp') => {
    const res = await ask(path, { method: 'POST', body, cookie, headers: { accept: 'application/json, text/event-stream' } });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
  const publishPage = async (name, page) => {
    const created = await act(CONTENT, 'createPage', { scopeId: 'common', name, page });
    expect(created.body?.ok, JSON.stringify(created.body)).toBe(true);
    const published = await act(CONTENT, 'publishPage', { target: created.body.target, name, draftId: created.body.draftId });
    expect(published.body, JSON.stringify(published.body)).toMatchObject({ ok: true, live: 1 });
  };

  it('what the site\'s modules offer — their tools and handlers, as their builds described them — for anybody', async () => {
    const res = await ask('/api/server-action/');
    expect(res.status).toBe(200);
    const { modules } = await res.json();
    const vault = modules.find((m) => m.module === VAULT);
    expect(vault.actions).toEqual([{
      name: 'peek',
      description: 'The value of a setting of the project, by its name',
      input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      capabilities: [],
      tool: 'peek_setting',
      readOnly: true,
      address: { route: '/api/peek' },
    }]);
    expect(vault.handlers).toEqual([
      { name: 'echo', description: 'Says back what it was sent', route: '/hooks/echo' },
      { name: 'ticks', description: 'Three ticks as server-sent events' },
    ]);
    const connector = modules.find((m) => m.module === CONNECTOR);
    expect(connector.handlers[0]).toMatchObject({ name: 'mcp', route: '/mcp' });
    expect(Object.keys(connector.handlers[0].settings.properties), 'what an address of it sets').toEqual(['title', 'instructions', 'signIn', 'tools']);
    expect(modules.find((m) => m.module === CONTENT).actions.map((a) => a.tool), 'the editor\'s content tools').toContain('edit_draft');
  });

  it('an address of the site points at a module\'s handler: it answers the request whole, a stream too', async () => {
    await publishPage('echo', { id: 'echo', reference: VAULT, pattern: '/hooks/echo', endpoint: { kind: 'handler', handler: 'echo' }, settings: { greeting: 'hi' }, children: [] });
    const res = await ask('/hooks/echo', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: undefined });
    expect(res.status).toBe(201);
    expect(res.headers.get('x-echo')).toBe('echo');
    const sent = await fetch(`${origin}/hooks/echo`, { method: 'POST', body: 'a webhook\'s body', headers: { 'content-type': 'text/plain' } });
    const said = await sent.json();
    expect(said).toMatchObject({ method: 'POST', body: 'a webhook\'s body', caller: null, endpoint: { address: 'echo', pattern: '/hooks/echo', handler: 'echo', settings: { greeting: 'hi' } } });
    const signed = await (await ask('/hooks/echo', { method: 'POST', cookie: editor, body: {} })).json();
    expect(signed.caller.login, 'who calls, as the host vouches').toBe('octocat');

    await publishPage('ticks', { id: 'ticks', reference: VAULT, pattern: '/live/ticks', endpoint: { kind: 'handler', handler: 'ticks' }, children: [] });
    const ticks = await ask('/live/ticks');
    expect(ticks.headers.get('content-type')).toBe('text/event-stream');
    expect(await ticks.text()).toBe('data: tick 1\n\ndata: tick 2\n\ndata: tick 3\n\n');

    const taken = await act(CONTENT, 'createPage', { scopeId: 'common', name: 'hostOwn', page: { id: 'h', reference: VAULT, pattern: '/__mosetta__/x', endpoint: { kind: 'handler', handler: 'echo' }, children: [] } });
    const refused = await act(CONTENT, 'publishPage', { target: taken.body.target, name: 'hostOwn', draftId: taken.body.draftId });
    expect(JSON.stringify(refused.body), 'the host\'s own routes are no address\'s').toContain('the host\'s own');
  });

  it('built-in /mcp serves site tools out of the box, reserves /mcp*, and custom handler endpoints still work on other routes', async () => {
    // Creating a custom page or endpoint at /mcp or /mcp/* is rejected with 400 RESERVED_ROUTE
    const blockedRoot = await act(CONTENT, 'createPage', {
      scopeId: 'common',
      name: 'blockedMcp',
      page: { id: 'mcp', reference: CONNECTOR, pattern: '/mcp', endpoint: { kind: 'handler', handler: 'mcp' }, children: [] },
    });
    expect(blockedRoot.body.ok, JSON.stringify(blockedRoot.body)).toBe(false);
    const blockedSub = await act(CONTENT, 'createPage', {
      scopeId: 'common',
      name: 'blockedMcpSub',
      page: { id: 'mcpSub', reference: CONNECTOR, pattern: '/mcp/foo', endpoint: { kind: 'handler', handler: 'mcp' }, children: [] },
    });
    expect(blockedSub.body.ok, JSON.stringify(blockedSub.body)).toBe(false);

    // Built-in /mcp works immediately with zero /mcp endpoint resource published
    const anonymous = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, null);
    expect(anonymous.status, 'nobody signed in').toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);

    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: new URL(origin).hostname } });
    expect(init.body.result.instructions).toContain('read_page');
    const listed = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listed.body.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['peek_setting', 'list_pages', 'edit_draft']));
    const called = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'peek_setting', arguments: { name: 'MAIL_KEY' } } });
    expect(called.body.result.isError, JSON.stringify(called.body)).toBeUndefined();
    expect(JSON.parse(called.body.result.content[0].text)).toEqual({ value: 'k3y-from-the-owner' });
    const bad = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'peek_setting', arguments: {} } });
    expect(bad.body.result.isError, 'an input the action refuses is the tool\'s error').toBe(true);
    expect((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);

    // A custom MCP handler endpoint may still be mounted on a non-reserved route such as /mcp-custom or /mcp-all
    await publishPage('mcpCustom', {
      id: 'mcpCustom',
      reference: CONNECTOR,
      pattern: '/mcp-custom',
      endpoint: { kind: 'handler', handler: 'mcp' },
      settings: { title: 'The VPS site', instructions: 'Tools of a site of its own.', tools: ['@fixture/vpssite/vault.peek'] },
      children: [],
    });
    const customInit = await mcp({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, undefined, '/mcp-custom');
    expect(customInit.body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'The VPS site' }, instructions: 'Tools of a site of its own.' });
    const customListed = await mcp({ jsonrpc: '2.0', id: 11, method: 'tools/list' }, undefined, '/mcp-custom');
    expect(customListed.body.result.tools, 'only the tools the address names').toEqual([{
      name: 'peek_setting',
      description: 'The value of a setting of the project, by its name',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      annotations: { readOnlyHint: true },
    }]);

    await publishPage('mcpAll', { id: 'mcpAll', reference: CONNECTOR, pattern: '/mcp-all', endpoint: { kind: 'handler', handler: 'mcp' }, children: [] });
    const all = (body) => mcp(body, undefined, '/mcp-all');
    const hello = await all({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(hello.body.result.instructions).toContain('Work like the editor does');
    const every = (await all({ jsonrpc: '2.0', id: 6, method: 'tools/list' })).body.result.tools.map((t) => t.name);
    expect(every).toEqual(expect.arrayContaining(['peek_setting', 'list_pages', 'edit_draft', 'discard_draft', 'save_draft', 'create_prefab', 'share_preview', 'media_upload_url', 'upload_media_from_url', 'read_notes', 'edit_notes', 'list_resources', 'read_journal']));
  });

  it('an assistant signs in through Root: registers, the person approves a frozen site ceiling, and its pass calls the tools', async () => {
    const resource = await (await ask('/.well-known/oauth-protected-resource/mcp')).json();
    expect(resource).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [identity.rootOrigin] });
    const server = await (await identity.rootAsk('/.well-known/oauth-authorization-server')).json();
    expect(server).toMatchObject({ issuer: identity.rootOrigin, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });

    const back = 'http://127.0.0.1:9/callback';
    const registered = await identity.rootAsk(new URL(server.registration_endpoint).pathname, { method: 'POST', body: { redirect_uris: [back], client_name: 'A test assistant' } });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = await registered.json();
    expect((await identity.rootAsk('/register', { method: 'POST', body: { redirect_uris: ['http://evil.example/cb'] } })).status, 'a plain-http address elsewhere').toBe(400);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const asked = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: back, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', resource: `${origin}/mcp` });
    const begin = async (parameters = asked, cookie = rootEditor) => {
      const started = await identity.rootAsk(`/authorize?${parameters}`, { cookie });
      expect(started.status).toBe(302);
      return identity.rootAsk(new URL(started.headers.get('location')).pathname + new URL(started.headers.get('location')).search, { cookie });
    };
    expect((await begin(asked, null)).status, 'nobody signed in: Root asks for sign-in').toBe(302);
    const other = new URLSearchParams(asked);
    other.set('redirect_uri', 'https://elsewhere.example/cb');
    const unregistered = await identity.rootAsk(`/authorize?${other}`, { cookie: rootEditor });
    expect(unregistered.status, 'an address it did not register: nothing is sent anywhere').toBe(400);
    expect(unregistered.headers.get('location')).toBeNull();
    const consentPage = await begin();
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get('x-frame-options')).toBe('DENY');
    const html = await consentPage.text();
    expect(html).toContain('Connect A test assistant');
    expect(html).toContain('New projects, scopes and permissions will require new consent');
    const requestOf = (page) => /name="request" value="([^"]+)"/.exec(page)[1];
    const agree = (nonce, decision, cookie = rootEditor) => identity.rootAsk('/authorize', {
      method: 'POST', cookie, headers: { origin: identity.rootOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request: nonce, decision, 'template.0': 'yes' }).toString(),
    });
    const nonce = requestOf(html);
    expect((await agree(nonce, 'approve', rootStranger)).status, 'another person cannot use this agreement').toBe(401);
    const denied = new URL((await agree(nonce, 'deny')).headers.get('location'));
    expect(denied.searchParams.get('error')).toBe('access_denied');
    const approvedPage = await begin();
    const allowed = await agree(requestOf(await approvedPage.text()), 'approve');
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get('location'));
    expect(`${location.origin}${location.pathname}`).toBe(back);
    expect(location.searchParams.get('state')).toBe('st-1');
    const code = location.searchParams.get('code');

    const trade = (fields) => fetch(`${identity.rootOrigin}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
    expect((await trade({ grant_type: 'authorization_code', code, redirect_uri: back, client_id: clientId, code_verifier: crypto.randomBytes(32).toString('base64url') })).status, 'a wrong proof').toBe(400);
    const keys = await (await trade({ grant_type: 'authorization_code', code, redirect_uri: back, client_id: clientId, code_verifier: verifier })).json();
    expect(keys.token_type).toBe('Bearer');
    expect(keys.expires_in).toBeGreaterThan(0);
    expect(keys.expires_in).toBeLessThanOrEqual(600);
    expect(keys.access_token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const jwks = await (await identity.rootAsk('/.well-known/jwks.json')).json();
    expect(jwks.keys.every((key) => !('d' in key)), 'only public verification keys leave Root').toBe(true);
    const verified = await jwtVerify(keys.access_token, createLocalJWKSet(jwks), { issuer: identity.rootOrigin, audience: identity.audience, algorithms: ['ES256'], typ: 'mosetta-access+jwt' });
    expect(verified.payload).toMatchObject({ iss: identity.rootOrigin, kind: 'program', sub: 'u_octocat' });
    expect((await trade({ grant_type: 'authorization_code', code, redirect_uri: back, client_id: clientId, code_verifier: verifier })).status, 'a code is good once').toBe(400);

    const withKey = (token) => ask('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'peek_setting', arguments: { name: 'MAIL_KEY' } } } });
    const called = await (await withKey(keys.access_token)).json();
    expect(JSON.parse(called.result.content[0].text)).toEqual({ value: 'k3y-from-the-owner' });
    const echoed = await (await ask('/hooks/echo', { method: 'POST', headers: { authorization: `Bearer ${keys.access_token}` }, body: {} })).json();
    expect(echoed.caller.login, 'the key stands for the person who agreed').toBe('octocat');
    expect(echoed.keyed, 'a private callback reaches the site; the raw program pass stays at its host').toBe(true);
    expect(echoed.caller.kind).toBe('program');
    expect((await withKey(`${keys.access_token}x`)).status, 'a forged key is nobody').toBe(401);

    // the editor's content tools answer the key as the person: a draft opened — with a link the
    // host made, that shows it for a day — then thrown away
    const tool = async (name, args) => {
      const said = await (await ask('/mcp-all', { method: 'POST', headers: { authorization: `Bearer ${keys.access_token}` }, body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name, arguments: args } } })).json();
      expect(said.result.isError, JSON.stringify(said)).toBeUndefined();
      const result = JSON.parse(said.result.content[0].text);
      expect(result, name + ': ' + JSON.stringify(result)).not.toMatchObject({ ok: false });
      return result;
    };
    const mcpPage = await tool('read_page', { name: 'mcpCustom', format: 'outline' });
    const opened = await tool('create_draft', { target: mcpPage.target, name: 'mcpCustom' });
    const openedPreview = await tool('share_preview', { name: 'mcpCustom', draftId: opened.draftId });
    expect(openedPreview.url, 'a link to the draft, explicitly made by the host').toMatch(new RegExp(`^${origin}/`));
    expect(await tool('discard_draft', { target: opened.target, name: 'mcpCustom', draftId: opened.draftId }))
      .toMatchObject({ ok: true, target: opened.target, discarded: opened.draftId });

    const prefab = await tool('create_prefab', { scopeId: 'common', name: 'callout',
      children: [{ id: 'say', reference: '@fixture/vpssite@0.0.1/greeting/component', settings: { text: 'Hi' } }],
      fields: [{ node: 'say', setting: 'text' }],
    });
    expect(prefab).toMatchObject({ ok: true, name: 'callout', seq: 1, target: { accessVersion: 1 } });
    expect(await tool('read_page', { kind: 'prefabs', name: 'callout', draftId: prefab.draftId })).toMatchObject({ outline: expect.stringContaining('say') });
    expect((await tool('share_preview', { kind: 'prefabs', name: 'callout', draftId: prefab.draftId })).url).toMatch(new RegExp(`^${origin}/`));
    const about = await tool('read_page', { name: 'about', format: 'outline' });
    const draft = await tool('create_draft', { target: about.target, name: 'about' });
    const { page, seq } = await tool('read_page', { name: 'about', draftId: draft.draftId, format: 'full' });
    const saved = await tool('save_draft', { target: draft.target, name: 'about', draftId: draft.draftId, seq, page: { ...page, meta: { title: 'About the shop' } } });
    expect(saved).toMatchObject({ ok: true, seq: seq + 1 });
    expect((await tool('read_page', { name: 'about', draftId: draft.draftId, format: 'full' })).page.meta).toEqual({ title: 'About the shop' });
    const shared = await tool('share_preview', { name: 'about', hours: 48 });
    expect(shared.url, 'the live page, for two days').toMatch(new RegExp(`^${origin}/`));
    await tool('discard_draft', { target: draft.target, name: 'about', draftId: draft.draftId });
    const { notes } = await tool('read_notes', {});
    expect(await tool('edit_notes', { target: notes.target, append: 'Ships to the EU.' })).toMatchObject({ ok: true, rev: 3 });
    expect((await tool('read_notes', {})).notes).toMatchObject({ text: 'A shop of stickers and mugs.\nShips to the EU.', by: 'octocat (assistant)' });
    const recorded = await ask(`/api/server-action/${MEMORY}/addJournal`, { method: 'POST', headers: { authorization: `Bearer ${keys.access_token}` }, body: { scopeId: 'common', source: 'assistant', action: 'create_prefab', summary: 'made the prefab callout (a draft)' } });
    expect(recorded.status, await recorded.clone().text()).toBe(200);
    const { entries } = await tool('read_journal', { limit: 5 });
    expect(entries[0]).toMatchObject({ by: { login: 'octocat' }, source: 'assistant', action: 'create_prefab', summary: 'made the prefab callout (a draft)' });

    const refreshed = await (await trade({ grant_type: 'refresh_token', refresh_token: keys.refresh_token, client_id: clientId })).json();
    expect(refreshed.access_token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect((await withKey(refreshed.access_token)).status).toBe(200);
  });

  it('an action at an address of the site: a JSON API at a route of its own — a GET\'s query its input', async () => {
    await publishPage('peek', { id: 'peek', reference: VAULT, pattern: '/api/peek', endpoint: { kind: 'action', action: 'peek' }, children: [] });
    const got = await ask('/api/peek?name=MAIL_KEY');
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ value: 'k3y-from-the-owner' });
    expect(await (await ask('/api/peek', { method: 'POST', body: { name: 'MAIL_KEY' } })).json()).toEqual({ value: 'k3y-from-the-owner' });
    expect((await ask('/api/peek')).status, 'an input the action refuses').toBe(400);
  });

  it('a changing request from another site vouches for nobody by its cookie', async () => {
    const res = await ask('/hooks/echo', { method: 'POST', cookie: editor, headers: { origin: 'https://evil.example' }, body: {} });
    expect((await res.json()).caller, 'its cookie came along, its person did not').toBeNull();
    const own = await ask('/hooks/echo', { method: 'POST', cookie: editor, headers: { origin }, body: {} });
    expect((await own.json()).caller.login).toBe('octocat');
  });
});
