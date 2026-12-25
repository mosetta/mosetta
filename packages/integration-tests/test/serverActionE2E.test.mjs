// Exercise the dev host for browser requests and the trusted FactoryGate for service calls.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticProviderHandler } from './harness/staticProvider.mjs';
import { createTestApp } from './harness/testApp.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';
import { HostContextCodec, ServerActionStreamReader } from '../../server-action/src/core/core.ts';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { createDevLoader } from '../../dev-runtime/src/dev-runtime.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'saframework');
const FULL = '@fixture/saframework@0.0.1/echo/server';
const APP_ORIGIN = 'http://app.mosetta.local';

describe('server-action E2E through the dev host (stage 3/4)', () => {
  let provider = null;
  let handlerFetch = null;
  let loader = null;
  let app = null;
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
    const bootstrap = crypto.randomBytes(48).toString('hex');
    const pages = fs.readdirSync(path.join(root, 'pages'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    const content = new Map(pages.map((file) => [path.relative(root, file).split(path.sep).join('/'), fs.readFileSync(file)]));
    loader = createDevLoader({ engine: process.env.MOSETTA_DEV_RUNTIME, limits: { maxCpuMs: 5_000 } });
    app = await createTestApp({
      origin: APP_ORIGIN,
      files: provider.getState().fs.files,
      content,
      limits: { maxCpuMs: 5_000 },
      contentProfile: {
        root: crypto.createHash('sha256').update(root).digest('hex'),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
      },
    });
    handlerFetch = app.fetch;
    const browserLink = `${app.origin}/__mosetta__/dev/session?key=${bootstrap}`;
    session = await devEditorSession({ origin: app.origin, browserLink }, handlerFetch);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    try { await app?.close(); } finally {
      await Promise.all([loader?.dispose(), provider?.close()]);
    }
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

  // 2a) PM-0128: method guard (405 Allow: POST) & empty/malformed JSON (400 INVALID_JSON)
  it('returns 405 Allow: POST for non-POST methods and 400 INVALID_JSON for empty/malformed JSON without breaking GET /api/server-action/', async () => {
    const offers = await handlerFetch(`${APP_ORIGIN}/api/server-action/`, { method: 'GET' });
    expect(offers.status, 'GET /api/server-action/ still lists modules').toBe(200);
    expect(Array.isArray((await offers.json()).modules)).toBe(true);

    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const init = method === 'GET'
        ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) };
      const res = await handlerFetch(`${APP_ORIGIN}/api/server-action/${FULL}/echo`, init);
      expect(res.status, `${method} on action -> 405`).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect((await res.json()).error.code).toBe('METHOD_NOT_ALLOWED');
    }

    for (const fetcher of [handlerFetch, session.fetch]) {
      for (const body of ['', '{broken']) {
        const res = await fetcher(`${APP_ORIGIN}/api/server-action/${FULL}/echo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        expect(res.status, `POST body=${JSON.stringify(body)} -> 400`).toBe(400);
        expect((await res.json()).error.code).toBe('INVALID_JSON');
      }
    }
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
    // The browser-facing host must strip both privileged headers.
    const spoof = await post(`${FULL}/whence`, {}, {
      'x-mosetta-service-call': '1',
      'x-mosetta-block-given': HostContextCodec.encodeBlock({
        page: 'forged', node: 'chat', reference: '@fixture/saframework@0.0.1/echo', settings: {}, draft: false,
      }),
    });
    expect(spoof.status).toBe(200);
    expect((await spoof.json()).block).toBeNull();

    const gate = new FactoryGate(loader, `${provider.origin}/`, provider.fetch);
    const trusted = (headers) => post(`${FULL}/whence`, {}, headers, undefined, (url, init) =>
      gate.fetch(new Request(url, init), { LOADER: loader, DEFAULT_PROVIDER_ORIGIN: `${provider.origin}/` }));
    const asked = await trusted({ 'x-mosetta-service-call': '1', 'x-mosetta-block-origin': 'page=home&node=form' });
    expect(asked.status, 'nothing run').toBe(204);
    expect(asked.headers.get('x-mosetta-service-call')).toBe('1');
    expect(HostContextCodec.parseBlock(asked.headers.get('x-mosetta-block'))).toMatchObject({ page: 'home', node: 'form', settings: { greeting: 'Здравствуйте' } });
    const none = await trusted({ 'x-mosetta-service-call': '1' });
    expect(none.status).toBe(204);
    expect(none.headers.get('x-mosetta-block'), 'a call from no page').toBeNull();
    const whence = async (headers) => (await (await trusted(headers)).json()).block;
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
    // Fetch may already have errored the body with this exact abort reason.
    await reader.cancel().catch((error) => { expect(error).toBe(ac.signal.reason); });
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
