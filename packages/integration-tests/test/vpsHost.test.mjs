// THE VPS PROFILE: an installation of mosetta with nothing of Cloudflare's — a site deployed by
// `mosetta deploy` into an S3-compatible store of its own, served by a host of its own
// (hostWorker.ts — nothing of the platform's in it) on plain workerd with text bindings only (its stores, its root key, its session key, its editors).
// No D1, no R2 binding, no KV, no Secrets Store, no Workers AI. While this stays green, code
// written over mosetta has not grown into the platform or into Cloudflare:
//   - the site opens, rendered on the server;
//   - the host says what it keeps for the editor (notes, conversations, secrets — no assistant);
//   - its owner sets a secret on the host, and a server action of the site gets it — sealed in
//     the store, never there in the clear;
//   - an editor makes a page and publishes it with the editor's own content module, and the page
//     is served.
// Real workerd (the Worker Loader is workerd's) — spawned, so not in the node-only run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkerdBin, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { freePort } from './harness/freePort.mjs';
import { startS3Fake } from './harness/s3Fake.mjs';
import { bundleHostWorker, writeHostConfig } from './harness/hostWorker.mjs';
import { editorId } from './harness/editorVersion.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'vpssite');
const cli = path.resolve(here, '..', '..', 'cli', 'bin', 'mosetta.mjs');
const CONTENT = editorId('server', 'content');
const VAULT = '_ns_vps_t_server_n_vault_v_0_0_1';
// the CLI runs beside this process's own S3 store: never block the event loop on it
const run = promisify(execFile);

/** the host's own session signing — the same code the host verifies with */
async function sessions() {
  const out = await esbuild.build({
    entryPoints: [path.resolve(here, '..', '..', 'cloudflare', 'src', 'session.ts')],
    bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

describe('the VPS profile: a host of its own, nothing of Cloudflare\'s', () => {
  const SESSION_SECRET = crypto.randomBytes(32).toString('base64');
  const SECRETS_KEY = crypto.randomBytes(32).toString('base64');
  let s3 = null;
  let child = null;
  let dir = '';
  let tmp = '';
  let origin = '';
  let editor = '';
  let stranger = '';

  const ask = (pathname, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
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
    const config = writeHostConfig({
      workerCode: (await bundleHostWorker()).code,
      port,
      text: {
        PROVIDERS: JSON.stringify(registry),
        SESSION_SECRET,
        SECRETS_KEY,
        EDITORS: 'octocat',
      },
    });
    dir = config.dir;
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });

    const { signSession, SESSION_COOKIE } = await sessions();
    editor = `${SESSION_COOKIE}=${await signSession({ via: 'github', login: 'octocat' }, SESSION_SECRET)}`;
    stranger = `${SESSION_COOKIE}=${await signSession({ via: 'github', login: 'somebody' }, SESSION_SECRET)}`;
  }, 240_000);

  afterAll(async () => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    if (child) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    await s3?.close();
    for (const d of [dir, tmp]) if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  it('the site opens, rendered on the server', async () => {
    const res = await ask('/', { headers: { accept: 'text/html' } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Served by a host of its own');
    expect(html).toContain('<title>A host of its own</title>');
  });

  it('the host says what it keeps for the editor: notes, conversations, secrets — no assistant, no journal', async () => {
    const described = await (await ask('/__mosetta__/project', { cookie: editor })).json();
    expect(described.signedIn).toEqual({ via: 'github', login: 'octocat' });
    expect(described.capabilities).toEqual({
      notes: '/__mosetta__/notes',
      conversations: '/__mosetta__/conversations',
      secrets: '/__mosetta__/secrets',
    });
  });

  it('its owner sets a secret on the host; a server action of the site gets it; the store keeps it sealed', async () => {
    expect((await act(VAULT, 'peek', { name: 'MAIL_KEY' }, null)).body).toEqual({ value: null });
    expect((await ask('/__mosetta__/secrets', { method: 'PUT', body: { scope: '/', name: 'MAIL_KEY', value: 'k3y-from-the-owner', secret: true } })).status, 'nobody signed in').toBe(401);
    expect((await ask('/__mosetta__/secrets', { method: 'PUT', cookie: stranger, body: { scope: '/', name: 'MAIL_KEY', value: 'x', secret: true } })).status, 'not an editor').toBe(403);
    const set = await ask('/__mosetta__/secrets', { method: 'PUT', cookie: editor, body: { scope: '/vps', name: 'MAIL_KEY', value: 'k3y-from-the-owner', secret: true } });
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
      reference: '_ns_vps_t_component_n_main_v_0_0_1',
      pattern: '/about',
      ssr: true,
      children: [{ id: 'hi', reference: '_ns_vps_t_component_n_greeting_v_0_0_1', settings: { text: 'Written in the editor' }, children: [] }],
    };
    expect((await act(CONTENT, 'createPage', { name: 'about', page }, stranger)).status, 'not an editor').toBe(403);
    const created = await act(CONTENT, 'createPage', { name: 'about', page });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
    const published = await act(CONTENT, 'publishPage', { name: 'about', draftId: created.body.draftId });
    expect(published.body, JSON.stringify(published.body)).toMatchObject({ ok: true, live: 1 });
    expect(s3.keys('site', 'pages/about/'), 'the page is in the site\'s own store').toContain('pages/about/versions/1.json');

    const res = await ask('/about', { headers: { accept: 'text/html' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Written in the editor');
  });
});
