// A server action executes END-TO-END through the render runner on pure Node.js (`@mosetta/dev-runtime`).
//   browser → POST /api/server-action/<full-id>/<action> → Node HTTP (FactoryGate)
//     → fetch monolith + glue from the PRIVATE provider → NodeWorkerLoader isolate → DI-resolve → Zod → run
//     → serialized result. Proves isolate execution, private-namespace read, and the DI/Zod glue.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticProviderHandler } from './harness/staticProvider.mjs';
import { createPortlessLoader } from './harness/nodeRunner.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';
import { DRAFT_ACCESS_HEADER, HostContextCodec, ServerActionStreamReader } from '../../server-action/src/core/core.ts';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { grantThrough } from '../../server/src/storeCapability.ts';
import { createStoreCapability } from '../../server/src/storeGrant.ts';
import { parseStoreConnectors } from '../../stores/src/stores.ts';
import { createDiskFetcher, NodeWorkerLoader, openNodeSqlStorage } from '../../dev-runtime/src/dev-runtime.ts';
import { DEV_CONTENT_PROFILE, DevContentProject, devContentContext, handleDevContentBootstrap } from '../../dev-runtime/src/devContent.ts';
import { createDevStoreReadFactory, devPreviewReadsThrough } from '../../dev-runtime/src/devStoreReads.ts';
import { handleDevProjectMemory } from '../../dev-runtime/src/devMemory.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'saframework');
const FULL = '@fixture/saframework@0.0.1/echo/server';
const APP_ORIGIN = 'http://app.mosetta.local';

describe('server-action E2E through Node worker runner (stage 3/4)', () => {
  let provider = null;
  let handlerFetch = null;
  let loader = null;
  let devContentProject = null;
  let contentRoot = '';
  let session = null;

  function post(route, body, headers = {}, signal = undefined, fetcher = handlerFetch) {
    return fetcher(`${APP_ORIGIN}/api/server-action/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
  }

  beforeAll(async () => {
    provider = await createStaticProviderHandler({ ...nodeBinding, root });
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-action-content-'));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    for (const name of ['prefabs', 'media', '.mosetta', 'static']) fs.mkdirSync(path.join(contentRoot, name), { recursive: true });
    const origin = APP_ORIGIN;
    const bootstrap = crypto.randomBytes(48).toString('hex');
    const browserLinkPath = path.join(contentRoot, '.mosetta', 'developer-login.url');
    fs.writeFileSync(browserLinkPath, `${origin}/__mosetta__/dev/session?key=${bootstrap}\n`, { mode: 0o600 });
    const providers = [
      { name: 'fixture', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${provider.origin}/__mosetta_s3__/`, bucket: 'content' } },
      { name: 'fixture', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${provider.origin}/` } },
      { name: 'fixture', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${provider.origin}/private/` } },
    ];
    const explicitRegistry = parseStoreConnectors(providers);
    const stateDir = path.join(contentRoot, '.mosetta', 'state');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const inMemoryFetch = async (input, init) => {
      const req = input instanceof Request
        ? (init ? new Request(input, init) : input)
        : new Request(new URL(String(input), origin), init);
      const reqOrigin = new URL(req.url).origin;
      if (reqOrigin === provider.origin) return provider.fetch(req);
      if (reqOrigin === origin && handlerFetch) return handlerFetch(req);
      return globalThis.fetch(req);
    };
    const baseLoader = new NodeWorkerLoader({ limits: { enforceSsrf: false, maxCpuMs: 5_000 } });
    loader = createPortlessLoader(baseLoader, inMemoryFetch);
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
        StoreCapability: ({ props }) => createStoreCapability(props, inMemoryFetch),
        DevStoreRead: createDevStoreReadFactory(env),
      },
    };
    const gate = new FactoryGate(loader, `${origin}/`, inMemoryFetch, explicitRegistry);
    handlerFetch = async (input, init) => {
      const request = input instanceof Request
        ? (init ? new Request(input, init) : input)
        : new Request(new URL(String(input), origin), init);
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
      const reqInit = { headers, signal: request.signal };
      if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
        reqInit.duplex = 'half';
      }
      return gate.fetch(new Request(request, reqInit), env, grantThrough(ctx, undefined, preview));
    };
    session = await devEditorSession({ origin, browserLinkPath }, handlerFetch);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await loader?.dispose();
    await devContentProject?.close();
    await provider?.close();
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
    const whence = async (headers, fetcher = handlerFetch) => {
      const response = await post(`${FULL}/whence`, {}, headers, undefined, fetcher);
      expect(response.status).toBe(200); return (await response.json()).block;
    };
    expect(await whence({ 'x-mosetta-block-origin': 'page=home&node=form' })).toEqual({
      page: 'home', node: 'form', reference: '@fixture/saframework@0.0.1/echo', settings: { greeting: 'Здравствуйте', hours: ['10:00'] }, draft: false,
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
    expect(HostContextCodec.parseBlock(asked.headers.get('x-mosetta-block'))).toMatchObject({ page: 'home', node: 'form', settings: { greeting: 'Здравствуйте' } });
    const none = await post(`${FULL}/whence`, {}, { 'x-mosetta-service-call': '1' });
    expect(none.status).toBe(204);
    expect(none.headers.get('x-mosetta-block'), 'a call from no page').toBeNull();
    const whence = async (headers) => (await (await post(`${FULL}/whence`, {}, headers)).json()).block;
    const given = { page: 'shop-home', node: 'chat', reference: '@fixture/saframework@0.0.1/echo', settings: { greeting: 'from the consumer' }, draft: false };
    expect(await whence({ 'x-mosetta-block-given': HostContextCodec.encodeBlock(given) })).toEqual(given);
    expect(await whence({ 'x-mosetta-block-given': HostContextCodec.encodeBlock({ ...given, reference: 'other@0.0.1/echo/component' }) }), 'another palette\'s block').toBeNull();
    expect(await whence({ 'x-mosetta-block-given': '', 'x-mosetta-block-origin': 'page=home&node=form' }), 'never the publisher\'s own page').toBeNull();
  });

  // 4b) a streaming action: its events come one by one through the runner, as the isolate sends them
  it('streams a streaming action\'s events through the runner, the end frame last', async () => {
    const started = Date.now();
    const res = await post(`${FULL}/count`, { upTo: 4 }, { accept: 'text/event-stream' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const seen = [];
    const end = await ServerActionStreamReader.read(res.body, (event) => seen.push({ ...event, at: Date.now() - started }));
    expect(end).toEqual({});
    expect(seen.map((e) => e.n)).toEqual([1, 2, 3, 4]);
    // not held back to the end: the first event came well before the last (30 ms apart in the isolate)
    expect(seen[3].at - seen[0].at).toBeGreaterThanOrEqual(60);
  });

  // 4c) a reader that goes away stops the action in the isolate: its signal aborts.
  it('tells the streaming action its reader went away', async () => {
    const id = `w-${Date.now()}`;
    const ac = new AbortController();
    const res = await post(`${FULL}/wait`, { id }, { accept: 'text/event-stream' }, ac.signal);
    expect(res.status).toBe(200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let first = '';
    const deadline = Date.now() + 5_000;
    while (!first.includes('data: {"n":1}')) {
      if (Date.now() > deadline) throw new Error('no first event');
      const { value, done } = await reader.read();
      if (done) break;
      first += decoder.decode(value, { stream: true });
    }
    expect(first).toContain('data: {"n":1}');
    ac.abort();
    await reader.cancel();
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
    const noMod = await post('@fixture/saframework@0.0.1/missing/server/echo', { text: 'x' });
    expect(noMod.status, 'unknown module → 404').toBe(404);
    expect((await noMod.json()).error.code, 'artifact-not-found surfaced').toBe('ARTIFACT_NOT_FOUND');
  });
});
