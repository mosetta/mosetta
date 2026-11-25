// A server action executes END-TO-END through the render runner on pure Node.js (`@mosetta/dev-runtime`).
//   browser → POST /api/server-action/<full-id>/<action> → Node HTTP (FactoryGate)
//     → fetch monolith + glue from the PRIVATE provider → NodeWorkerLoader isolate → DI-resolve → Zod → run
//     → serialized result. Proves isolate execution, private-namespace read, and the DI/Zod glue.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { serveWebFetch } from './harness/nodeRunner.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';
import { DRAFT_ACCESS_HEADER, encodeBlock, parseBlock, readServerActionStream } from '../../server-action/src/core/core.ts';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { grantThrough } from '../../server/src/storeCapability.ts';
import { createStoreCapability } from '../../server/src/storeGrant.ts';
import { createDiskFetcher, NodeWorkerLoader, openNodeSqlStorage } from '../../dev-runtime/src/dev-runtime.ts';
import { DEV_CONTENT_PROFILE, DevContentProject, devContentContext, handleDevContentBootstrap } from '../../dev-runtime/src/devContent.ts';
import { createDevStoreReadFactory, devPreviewReadsThrough } from '../../dev-runtime/src/devStoreReads.ts';
import { handleDevProjectMemory } from '../../dev-runtime/src/devMemory.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'saframework');
const FULL = '_ns_sa_t_server_n_echo_v_0_0_1';

describe('server-action E2E through Node worker runner (stage 3/4)', () => {
  let port = 0;
  let provider = null;
  let server = null;
  let loader = null;
  let devContentProject = null;
  let contentRoot = '';
  let session = null;

  function post(route, body, headers = {}, signal = undefined, fetcher = fetch) {
    return fetcher(`http://127.0.0.1:${port}/api/server-action/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
  }

  beforeAll(async () => {
    port = await freePort();
    provider = await startStaticProvider({ ...nodeBinding, root, port: await freePort() });
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-action-content-'));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    for (const name of ['prefabs', 'media', '.mosetta', 'static']) fs.mkdirSync(path.join(contentRoot, name), { recursive: true });
    const origin = `http://127.0.0.1:${port}`;
    const bootstrap = crypto.randomBytes(48).toString('hex');
    const browserLinkPath = path.join(contentRoot, '.mosetta', 'developer-login.url');
    fs.writeFileSync(browserLinkPath, `${origin}/__mosetta__/dev/session?key=${bootstrap}\n`, { mode: 0o600 });
    const providers = [
      { name: 'fixture', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${provider.origin}/__mosetta_s3__/`, bucket: 'content' } },
      { name: 'fixture', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${provider.origin}/` } },
      { name: 'fixture', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${provider.origin}/private/` } },
    ];
    const stateDir = path.join(contentRoot, '.mosetta', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    loader = new NodeWorkerLoader({ limits: { enforceSsrf: false, maxCpuMs: 5_000 } });
    const baseEnv = {
      DEFAULT_PROVIDER_ORIGIN: `${origin}/`,
      PROVIDERS: JSON.stringify(providers),
      LOADER: loader,
      PAGES: createDiskFetcher(path.join(contentRoot, 'pages'), { writable: true }),
      PREFABS: createDiskFetcher(path.join(contentRoot, 'prefabs'), { writable: true }),
      APP: createDiskFetcher(contentRoot, { writable: false }),
      DEV_CONTENT_PROFILE,
      DEV_CONTENT_ROOT: crypto.createHash('sha256').update(contentRoot).digest('hex'),
      DEV_CONTENT_BOOTSTRAP: bootstrap,
      DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    };
    const contentStorage = openNodeSqlStorage(path.join(stateDir, 'content-profile.sqlite'));
    devContentProject = new DevContentProject(contentStorage, baseEnv);
    const env = { ...baseEnv, DEV_CONTENT_PROJECT: devContentProject };
    const ctx = {
      exports: {
        StoreCapability: ({ props }) => createStoreCapability(props, fetch.bind(globalThis)),
        DevStoreRead: createDevStoreReadFactory(env),
      },
    };
    const gate = FactoryGate.fromEnv(env);
    server = await serveWebFetch(async (request) => {
      const reqPath = new URL(request.url).pathname;
      const bootstrapRes = await handleDevContentBootstrap(request, env, reqPath);
      if (bootstrapRes) return bootstrapRes;
      const principal = await devContentContext(request, env, false);
      const memory = await handleDevProjectMemory(request, env, principal, reqPath);
      if (memory) return memory;
      const preview = await devPreviewReadsThrough(request, env, ctx, principal);
      const headers = new Headers(request.headers);
      headers.delete(DRAFT_ACCESS_HEADER);
      if (preview) headers.set(DRAFT_ACCESS_HEADER, '1');
      const init = { headers, signal: request.signal };
      if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
        init.duplex = 'half';
      }
      return gate.fetch(new Request(request, init), env, grantThrough(ctx, undefined, preview));
    }, { port });
    session = await devEditorSession({ origin, browserLinkPath });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await server?.close();
    await loader?.dispose();
    devContentProject?.close();
    provider?.watcher.close();
    provider?.server.close();
    if (contentRoot) fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  // 1) happy path → action runs in the isolate, echoes input
  it('executes the action E2E via the Worker Loader isolate', async () => {
    const ok = await post(`${FULL}/echo`, { text: 'hello world' });
    expect(ok.status, 'action returns 200').toBe(200);
    expect(await ok.json(), 'action executed in isolate and echoed input').toEqual({ echoed: 'hello world' });
  });

  // 2) Zod validation failure → 400
  it('rejects bad input with 400 SERVER_ACTION_VALIDATION', async () => {
    const bad = await post(`${FULL}/echo`, { text: 123 });
    expect(bad.status, 'invalid input → 400').toBe(400);
    expect((await bad.json()).error.code, 'zod validation error surfaced').toBe('SERVER_ACTION_VALIDATION');
  });

  // 3) unknown action on a real module → 404 (DI resolve miss)
  it('answers 404 SERVER_ACTION_NOT_FOUND for an unknown action', async () => {
    const noAction = await post(`${FULL}/nope`, { text: 'x' });
    expect(noAction.status, 'unknown action → 404').toBe(404);
    expect((await noAction.json()).error.code, 'action-not-found surfaced').toBe('SERVER_ACTION_NOT_FOUND');
  });

  // 4) the calling block: the runner reads the node off the page itself — the browser only says
  // where the call comes from; a block forged from outside never reaches the action
  it('hands the action the block it is called from, read off the page by the runner', async () => {
    const whence = async (headers, fetcher = fetch) => {
      const response = await post(`${FULL}/whence`, {}, headers, undefined, fetcher);
      expect(response.status).toBe(200); return (await response.json()).block;
    };
    expect(await whence({ 'x-mosetta-block-origin': 'page=home&node=form' })).toEqual({
      page: 'home', node: 'form', reference: '_ns_sa_t_component_n_echo_v_0_0_1', settings: { greeting: 'Здравствуйте', hours: ['10:00'] }, draft: false,
    });
    const forged = btoa(JSON.stringify({ page: 'home', node: 'form', reference: 'x', settings: { hours: ['03:00'] }, draft: false }));
    expect(await whence({ 'x-mosetta-block': forged }), 'a block from outside is nobody\'s word').toBeNull();
    expect(await whence({ 'x-mosetta-block-origin': 'page=home&node=older' }), 'another release\'s block').toBeNull();
    const previewOrigin = { 'x-mosetta-block-origin': 'preview=home.d00dfeed-0001&node=fresh' };
    expect(await whence({ ...previewOrigin, 'x-mosetta-draft-access': '1' }), 'a client flag grants no draft access').toBeNull();
    expect(await whence(previewOrigin, session.fetch), 'a draft, with the real local host session')
      .toMatchObject({ node: 'fresh', settings: { greeting: 'draft' }, draft: true });
    expect((await session.fetch('/__mosetta__/dev/session/revoke', { method: 'POST' })).status).toBe(200);
    expect(await whence(previewOrigin, session.fetch), 'the same revoked session grants no draft access').toBeNull();
  });

  // 4a) a palette taken as a service: the consumer's runner reads the block alone and runs nothing;
  // the publisher's runner takes the block its host was given — the action's palette's only, and
  // never reads its own pages for it
  it('reads a service call\'s block for its host, and takes the block a host gives', async () => {
    const asked = await post(`${FULL}/whence`, {}, { 'x-mosetta-service-call': '1', 'x-mosetta-block-origin': 'page=home&node=form' });
    expect(asked.status, 'nothing run').toBe(204);
    expect(asked.headers.get('x-mosetta-service-call')).toBe('1');
    expect(parseBlock(asked.headers.get('x-mosetta-block'))).toMatchObject({ page: 'home', node: 'form', settings: { greeting: 'Здравствуйте' } });
    const none = await post(`${FULL}/whence`, {}, { 'x-mosetta-service-call': '1' });
    expect(none.status).toBe(204);
    expect(none.headers.get('x-mosetta-block'), 'a call from no page').toBeNull();
    const whence = async (headers) => (await (await post(`${FULL}/whence`, {}, headers)).json()).block;
    const given = { page: 'shop-home', node: 'chat', reference: '_ns_sa_t_component_n_echo_v_0_0_1', settings: { greeting: 'from the consumer' }, draft: false };
    expect(await whence({ 'x-mosetta-block-given': encodeBlock(given) })).toEqual(given);
    expect(await whence({ 'x-mosetta-block-given': encodeBlock({ ...given, reference: '_ns_other_t_component_n_echo_v_0_0_1' }) }), 'another palette\'s block').toBeNull();
    expect(await whence({ 'x-mosetta-block-given': '', 'x-mosetta-block-origin': 'page=home&node=form' }), 'never the publisher\'s own page').toBeNull();
  });

  // 4b) a streaming action: its events come one by one through the runner, as the isolate sends them
  it('streams a streaming action\'s events through the runner, the end frame last', async () => {
    const started = Date.now();
    const res = await post(`${FULL}/count`, { upTo: 4 }, { accept: 'text/event-stream' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const seen = [];
    const end = await readServerActionStream(res.body, (event) => seen.push({ ...event, at: Date.now() - started }));
    expect(end).toEqual({});
    expect(seen.map((e) => e.n)).toEqual([1, 2, 3, 4]);
    // not held back to the end: the first event came well before the last (30 ms apart in the isolate)
    expect(seen[3].at - seen[0].at).toBeGreaterThanOrEqual(60);
  });

  // 4c) a reader that goes away stops the action in the isolate: its signal aborts. The socket is
  // closed outright (node:http) — a fetch's abort may keep the connection for the pool
  it('tells the streaming action its reader went away', async () => {
    const id = `w-${Date.now()}`;
    const first = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/server-action/${FULL}/wait`, headers: { 'content-type': 'application/json', accept: 'text/event-stream' } }, (res) => {
        res.once('data', (chunk) => {
          resolve(String(chunk));
          req.destroy();
        });
      });
      req.on('error', () => undefined);
      req.end(JSON.stringify({ id }));
      setTimeout(() => reject(new Error('no first event')), 5000);
    });
    expect(first).toContain('data: {"n":1}');
    let stopped = false;
    // the action is quiet: the reader's leaving is noticed at the stream's next beat (every 5 s)
    for (let i = 0; i < 90 && !stopped; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      stopped = (await (await post(`${FULL}/stopped`, { id })).json()).stopped;
    }
    expect(stopped, 'the action\'s signal aborted once the reader left').toBe(true);
  });

  // 5) unknown module → 404 (private monolith not found; the THIN RUNNER answers "can't serve"
  // generically — it fetches whatever artifact the verdict names)
  it('answers 404 ARTIFACT_NOT_FOUND for an unknown module', async () => {
    const noMod = await post('_ns_sa_t_server_n_missing_v_0_0_1/echo', { text: 'x' });
    expect(noMod.status, 'unknown module → 404').toBe(404);
    expect((await noMod.json()).error.code, 'artifact-not-found surfaced').toBe('ARTIFACT_NOT_FOUND');
  });
});
