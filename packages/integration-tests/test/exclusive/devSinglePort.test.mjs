// The Node dev server owns one port for static files, rendering, content and SSE.
// The isolate loader executes application code behind that server.
// The practical motive: dev is exposed through a tunnel (cloudflared/ngrok) so a production app
// can pull a module straight from someone else's dev, and one address is tunneled. Pins:
//  1) static of all zones is served from the same port as render, byte-identical to the build;
//  2) S3-like entry: bucket = STORE: code buckets are readable and listable,
//     managed content is read/list only; typed Root commands own writes;
//  3) typed managed creation/publication/deletion; raw writes refused403 on both storage surfaces;
//  3a) the self-description descriptor `/__mosetta__/providers` instead of capabilities;
//  3b) CLOSED BY DEFAULT: private surfaces respond only to a SigV4 signature, the
//      key's intent = ACL; sourcemaps are open ONLY for loopback (DevTools cannot sign);
//  4) writing the next build is ALL OR NOTHING: a failed build leaves the previous tree intact,
//     the lock is released regardless, and the reason goes to status (`dev.json`) for the overlay;
//  5) the LOCK is a file: while it exists, the worker answers NEITHER static NOR render;
//  6) the server holds SSE reload, and the signal is a counter bumped on CODE edits.
import { COLD_BUILD_TIMEOUT } from '../harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startDev } from '../../../cli/src/dev.mjs';
import { artifactKeyOf, entityDirOf } from '../../../build/src/moduleName.mjs';
import { probePort } from '../harness/workerd.mjs';
import { nodeBinding } from '../harness/buildBinding.mjs';
import { signedFetch } from '../harness/sign.mjs';
import { devEditorSession } from '../harness/devEditorSession.mjs';
import { readThreeTierCatalogFromMemFs } from '../helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', 'fixtures', 'renderapp');
const cssFile = path.join(root, 'tiles', 'hello', 'hello.styles.css');
const componentFile = path.join(root, 'tiles', 'hello', 'hello.component.tsx');
const PROBE = 'tmpprobe'; // temporary content entity: created and removed through the channel itself
const runtime = process.env.MOSETTA_WORKERD_BINARY || process.env.MOSETTA_WORKERD_SHA256
  ? 'workerd' : process.env.MOSETTA_DEV_RUNTIME ?? 'node';

function cssUrlOf(name) {
  return `/${artifactKeyOf(`@fixture/renderapp@0.0.1/${name}/component`, 'css')}`;
}

/** frames off the dev stream: a chunk boundary is not a frame boundary, so buffer until a blank line */
function listenDevStream(origin, onFrame) {
  let buffer = '';
  return http.get(`${origin}/__mosetta__/reload`, (res) => {
    res.on('data', (chunk) => {
      buffer += String(chunk);
      let cut = buffer.indexOf('\n\n');
      while (cut !== -1) {
        onFrame(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
        cut = buffer.indexOf('\n\n');
      }
    });
  });
}

function statusOfFrame(frame) {
  return frame.startsWith('event: status') ? JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) : null;
}

async function waitFor(what, cond, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (!(await cond())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`TIMEOUT: ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe(`dev single port (${runtime})`, () => {
  let cssOriginal = null;
  let componentOriginal = null;
  let port = 0;
  let dev = null;
  let session = null;
  let contentRoot = '';
  let target = null;
  let state = null;
  let entities = null;
  let jsRel = null;
  let sse = null;

  // Status-only assertions still own their response body. Drain it before the next request
  // so pooled sockets are not left occupied while the file watcher rebuilds the app.
  const received = async (p, init, send) => {
    try {
      const response = await send();
      const body = response.body === null ? null : await response.arrayBuffer();
      return new Response(body, response);
    } catch (error) {
      throw new Error(`${init?.method ?? 'GET'} ${p} failed`, { cause: error });
    }
  };
  const get = (p, init) => received(p, init, () => fetch(`${dev.origin}${p}`, init));
  // dev is closed by default: private surfaces require a SigV4 signature;
  // the key's intent = ACL — read reads and lists, write also writes
  const rget = (p, init) => received(p, init, () => signedFetch(`${dev.origin}${p}`, init, dev.keys.read));
  const wsend = (p, init) => received(p, init, () => signedFetch(`${dev.origin}${p}`, init, dev.keys.write));

  const contentUrl = (rel) => `/__mosetta__/content/${rel}`;
  const s3ContentUrl = (rel) => `/__mosetta_s3__/content/${rel}`;
  const put = (rel, body) => wsend(contentUrl(rel), { method: 'PUT', body: JSON.stringify(body) });
  const doc = (pattern) => ({ id: PROBE, reference: '@fixture/renderapp@0.0.1/main/component', pattern, children: [] });
  async function command(action, input) {
    const response = await session.fetch('/__mosetta__/content/commands', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
    const body = await response.json(); expect(response.status, `${action}: ${JSON.stringify(body)}`).toBe(200);
    expect(body.ok, `${action}: ${JSON.stringify(body)}`).toBe(true); return body;
  }

  // Cold app and host compilation is setup, not a startup-speed assertion.
  beforeAll(async () => {
    cssOriginal = fs.readFileSync(cssFile, 'utf8');
    componentOriginal = fs.readFileSync(componentFile, 'utf8');
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-devsingle-content-'));
    for (const name of ['pages', 'prefabs']) if (fs.existsSync(path.join(root, name))) fs.cpSync(path.join(root, name), path.join(contentRoot, name), { recursive: true });
    dev = await startDev({ root, contentRoot, port, runtime, sandbox: false, typecheck: false, ...nodeBinding });
    port = dev.server.port;
    expect(port).toBeGreaterThan(0);
    expect(dev.origin).toBe(`http://127.0.0.1:${port}`);
    expect(dev.runtime).toBe(runtime);
    session = await devEditorSession(dev);
    state = dev.builder.getState();
    entities = readThreeTierCatalogFromMemFs(state.fs, 'public');
    const jsEntry = entities.find((e) => state.fs.get(`public/${artifactKeyOf(e.id)}`) !== undefined);
    jsRel = artifactKeyOf(jsEntry.id);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    sse?.destroy();
    dev?.buildStore.unlock();
    if (cssOriginal !== null) fs.writeFileSync(cssFile, cssOriginal);
    if (componentOriginal !== null) fs.writeFileSync(componentFile, componentOriginal);
    await dev?.shutdown();
    if (contentRoot) fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('serves static of all zones from the render port: public/private, ETag+304', async () => {
    const catalog = await get('/index.json');
    expect(catalog.status, 'public zone is served from the root, like a CDN').toBe(200);
    expect(await catalog.text(), 'bytes are the same as built').toBe(state.fs.get('public/index.json'));
    const js = await get(`/${jsRel}`);
    expect(js.status, 'module artifact is served').toBe(200);
    expect(decodeURIComponent(js.headers.get('sourcemap') ?? ''), 'sourcemap pairing preserved: the map is in the private twin')
      .toBe(`/private/${jsRel}.map`);
    // the map WITHOUT a signature but with a loopback Host — the only exception of closed dev:
    // DevTools cannot sign; through a tunnel the Host is public and maps are closed
    expect((await get(`/private/${jsRel}.map`)).status, 'private zone is on this port too').toBe(200);
    expect((await get(`/private/${jsRel}`)).status,
      'but a NON-map from the private zone without a signature is closed even from loopback').toBe(403);
    const etag = js.headers.get('etag');
    expect(etag, 'artifact carries an ETag').toBeTruthy();
    expect((await get(`/${jsRel}`, { headers: { 'If-None-Match': etag } })).status,
      'conditional request → 304 (browser and runner caches work)').toBe(304);
  });

  it('S3 entry: private-code listing + read by key, code buckets read-only', async () => {
    // S3-like entry — bucket = store; private buckets require a signature
    const listing = await (await rget('/__mosetta_s3__/private-code/?prefix=@fixture/')).json();
    assert.ok(Array.isArray(listing.Contents) && listing.Contents.length > 0, 'listing by prefix returns objects');
    assert.ok(listing.Contents.every((o) => o.Key.startsWith('@fixture/') && typeof o.Size === 'number' && o.ETag),
      'keys are bucket-relative, objects carry a size and an ETag');
    expect(await (await get('/__mosetta_s3__/public-code/index.json')).text(), 'object read through the S3 entry')
      .toBe(state.fs.get('public/index.json'));
    expect((await get('/__mosetta_s3__/nosuchbucket/x')).status, 'unknown bucket → 404').toBe(404);
    // a WRITE to the public store needs the write key (its media/ corner is writable — uploads);
    // unsigned it is refused at the gate; signed, an artifact path still answers 405 (contentEndpoints)
    expect((await get('/__mosetta_s3__/public-code/index.json', { method: 'PUT', body: '{}' })).status,
      'code buckets: an unsigned write is refused by the closed dev').toBe(403);
  });

  it('renders on the same port (artifacts from disk, no network self-requests)', async () => {
    // the runner takes the router from the content-private zone through disk
    const page = await get('/');
    const html = await page.text();
    expect(page.status, html.slice(0, 512)).toBe(200);
    expect(html.includes('<html') && html.includes('pageContent'), 'this is the render shell HTML').toBe(true);
  });

  it('typed content writes publish through a saved target while every raw managed write stays closed', async () => {
    expect((await put(`pages/${PROBE}/versions/1.json`, doc('/tmpprobe'))).status, 'raw write key is not a managed writer').toBe(403);
    expect(fs.existsSync(path.join(contentRoot, 'pages', PROBE)), 'raw refusal precedes source I/O').toBe(false);
    const created = await command('create', { kind: 'pages', name: PROBE, scopeId: 'common', document: doc('/tmpprobe') });
    target = Object.freeze({ ...created.target });
    expect(target).toMatchObject({ resourceId: expect.any(String), incarnation: expect.any(String), accessVersion: 1 });
    expect(fs.existsSync(path.join(contentRoot, 'pages', PROBE, 'drafts', `${created.draftId}.json`)), 'the Root actor wrote a draft').toBe(true);
    expect((await command('publish', { target, draftId: created.draftId })).live).toBe(1);
    const meta = fs.readFileSync(path.join(contentRoot, 'pages', PROBE, 'page.json'), 'utf8');
    expect((await put(`pages/${PROBE}/versions/1.json`, doc('/changed'))).status, 'raw version replacement denied').toBe(403);
    expect((await put(`pages/${PROBE}/page.json`, { scopeId: 'common', accessVersion: 1, live: null, versions: { 1: 'draft' } })).status,
      'raw rollback of publication denied').toBe(403);
    const cookieWrite = await session.fetch(contentUrl(`pages/${PROBE}/versions/1.json`), { method: 'PUT', body: '{}' });
    expect(cookieWrite.status, 'a browser session also has no raw write port').toBe(403); await cookieWrite.body?.cancel();
    expect(fs.readFileSync(path.join(contentRoot, 'pages', PROBE, 'page.json'), 'utf8')).toBe(meta);
    const published = await (await get('/__mosetta__/pages/published/')).json();
    expect(published.some((key) => key.includes(`~${PROBE}~1`)), 'typed publication enters the route table').toBe(true);
    expect((await (await get(`/__mosetta__/pages/${PROBE}/1.json`)).json()).pattern).toBe('/tmpprobe');
    expect((await (await rget(contentUrl('pages/'))).json()).includes(PROBE)).toBe(true);
    const s3Keys = await (await rget(`/__mosetta_s3__/content/?prefix=pages/${PROBE}/`)).json();
    expect(s3Keys.Contents.some((one) => one.Key === `pages/${PROBE}/versions/1.json`)).toBe(true);
    const markers = await (await rget('/__mosetta_s3__/content/?prefix=pages/published/')).json();
    expect(markers.Contents.some((one) => one.Key.endsWith(`~${PROBE}~1`)), 'S3 marker projection agrees with the public table').toBe(true);
    expect((await (await rget(s3ContentUrl(`pages/${PROBE}/versions/1.json`))).json()).pattern).toBe('/tmpprobe');
    expect((await wsend(s3ContentUrl(`pages/${PROBE}/versions/1.json`), { method: 'PUT', body: JSON.stringify(doc('/x')) })).status,
      'S3 managed writes are denied too').toBe(403);
    expect((await get('/__mosetta_s3__/content/?prefix=pages/')).status).toBe(403);
    expect((await get('/__mosetta_s3__/private-code/index.json')).status).toBe(403);
    expect((await get(contentUrl(`pages/${PROBE}/versions/1.json`))).status).toBe(403);
    expect((await rget(s3ContentUrl('pages/authprobe/versions/1.json'), { method: 'PUT', body: '{}' })).status).toBe(403);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'authprobe')), 'read-key refusal precedes source I/O').toBe(false);
  });

  it('deletes through the typed saved target and denies raw deletion first', async () => {
    expect((await wsend(contentUrl(`pages/${PROBE}`), { method: 'DELETE' })).status).toBe(403);
    expect(fs.existsSync(path.join(contentRoot, 'pages', PROBE))).toBe(true);
    await command('delete', { target });
    expect(fs.existsSync(path.join(contentRoot, 'pages', PROBE, 'page.json'))).toBe(false);
    expect(fs.existsSync(path.join(contentRoot, 'pages', PROBE, 'versions', '1.json'))).toBe(false);
    expect((await rget(contentUrl(`pages/${PROBE}/page.json`))).status).toBe(404);
    expect(await (await rget(contentUrl('pages/'))).json()).not.toContain(PROBE);
  });

  it('providers descriptor: content writable, endpoint from request origin', async () => {
    // the self-description descriptor — replaced /__mosetta__/capabilities
    const providers = await (await get('/__mosetta__/providers')).json();
    const content = providers.find((p) => p.store === 'content');
    const pubCode = providers.find((p) => p.store === 'public-code');
    const privCode = providers.filter((p) => p.store === 'private-code');
    expect(content.intent, 'the editor looks here: content has write').toBe('read-write');
    expect(content.connector.transport, 'content is served by the S3 entry').toBe('s3');
    expect(content.connector.endpoint.startsWith(dev.origin), 'endpoint is built from the request origin (tunnel)').toBe(true);
    expect(pubCode.connector.transport, 'public-code is a plain fetch by URL (for SSR links)').toBe('web');
    expect(privCode.length > 0 && privCode.every((p) => p.intent === 'read'), 'private-code is read-only').toBe(true);
    expect([...new Set(privCode.map((p) => p.connector.transport))].sort(),
      'private-code in two connectors: web for reads (same URLs), s3 for listing').toEqual(['s3', 'web']);
    // the path itself is no longer special (it goes to render as a regular route) — what matters
    // is that the `{writable}` capability response no longer exists
    expect((await (await get('/__mosetta__/capabilities')).text()).includes('"writable"'),
      'the old capabilities crutch is gone').toBe(false);
  });

  it('catalog layout: in-RAM buildStore serves current/, no temp staticDir, status clean', async () => {
    expect(dev.staticDir, 'no temporary static directory on disk').toBeUndefined();
    expect(dev.buildStore.files.has('current/public/index.json'),
      'the `current/` tree is served from RAM').toBe(true);
    expect(await (await get('/__mosetta_dev__/status.json')).json(),
      'status: build and types are clean').toEqual({ ok: true, build: null, typescript: null, runtime: null, stamp: '' });
    // the error overlay lives in the dev prolog (it ships with the LAST SUCCESSFUL build and thus
    // works when the build is broken); check that it is in the artifact and polls the status
    const prolog = await (await get(`/${entityDirOf(entities.find((e) => e.reference?.type === 'script').id)}/loader.js`)).text();
    // the status rides the reload STREAM — the browser spends no socket and no second of latency
    // on polling (the endpoint above stays for tools and for this very test)
    expect(/addEventListener\(['"]status['"]/.test(prolog), 'the dev prolog takes the status off the stream').toBe(true);
    expect(prolog.includes('status.json'), 'and polls nothing').toBe(false);
    // and ONE talker per origin: the lock elects it, the channel carries the news to the rest
    // (the editor alone is three realms per tab — a subscription each would drain the origin)
    expect(/new BroadcastChannel\(['"]mosetta-dev['"]\)/.test(prolog), 'the dev news fans out over a channel').toBe(true);
    expect(/locks\.request\(['"]mosetta-dev-channel['"]/.test(prolog), 'and a web lock elects the single talker').toBe(true);
  });

  it('build failure: previous tree intact, lock released, reason in status', async () => {
    const beforeBytes = await (await get(cssUrlOf('hello'))).text();
    // the page hears about a broken build from the STREAM (the overlay polls nothing) — witness
    // the pushed frame, not just the endpoint
    const pushed = [];
    const stream = listenDevStream(dev.origin, (frame) => {
      const status = statusOfFrame(frame);
      if (status) pushed.push(status);
    });
    fs.writeFileSync(componentFile, 'import { nope } from "./nowhere-at-all";\nexport default nope;\n');
    await waitFor('the build failed and it is visible in status', async () => (await (await get('/__mosetta_dev__/status.json')).json()).ok === false);
    await waitFor('and the failure was PUSHED down the stream', () => pushed.some((s) => s.ok === false && /nowhere-at-all/.test(s.build ?? '')));
    stream.destroy();
    const broken = await (await get('/__mosetta_dev__/status.json')).json();
    expect(broken.build, 'status carries the real failure reason').toMatch(/nowhere-at-all/);
    expect(broken.stamp, 'the problem has a fingerprint — the overlay remembers which one was dismissed').toBeTruthy();
    expect(await (await get(cssUrlOf('hello'))).text(),
      'the previous tree is served whole: writing the next build is all or nothing').toBe(beforeBytes);
    expect((await get('/')).status, 'the lock was released despite the failure — dev is not stuck').toBe(200);
    fs.writeFileSync(componentFile, componentOriginal);
    await waitFor('status cleared after the fix', async () => (await (await get('/__mosetta_dev__/status.json')).json()).ok === true);
  });

  it('lock gate: static and render wait under the lock, answer immediately after unlock', async () => {
    dev.buildStore.lock();
    let staticDone = false;
    let renderDone = false;
    const pendingStatic = get('/index.json').then(() => { staticDone = true; });
    const pendingRender = get('/').then(() => { renderDone = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(staticDone, 'under the lock static is NOT served (build in progress)').toBe(false);
    expect(renderDone, 'under the lock render waits too — otherwise the shell is new but modules are old').toBe(false);
    dev.buildStore.unlock();
    await Promise.all([pendingStatic, pendingRender]);
  });

  it('code edit: new generation is served + SSE reload arrives from the worker', async () => {
    // the worker holds SSE reload; the signal is a counter node bumps on CODE edits
    const reloads = [];
    const statuses = [];
    sse = listenDevStream(dev.origin, (frame) => {
      const status = statusOfFrame(frame);
      if (status) statuses.push(status);
      else if (frame === 'data: reload') reloads.push(Date.now());
    });
    // the stream greets a fresh listener with the current status — that is what replaced polling
    await waitFor('the status arrives on connect', () => statuses.length > 0);
    expect(statuses[0].ok, 'the greeting carries the real status').toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(cssFile, `${cssOriginal}\n.devSinglePort-probe { color: #123456; }\n`);
    const cssUrl = cssUrlOf('hello');
    await waitFor('the new css reached the worker', async () => (await (await get(cssUrl)).text()).includes('devSinglePort-probe'));
    await waitFor('SSE event about the code edit', () => reloads.length > 0);
    sse.destroy();
    sse = null;
  });

  it('shutdown frees the port cleanly', async () => {
    // shutdown must free the port — otherwise the next `mosetta dev` will not start
    const listeners = process.listenerCount('SIGINT');
    const closing = dev.shutdown();
    expect(process.listenerCount('SIGINT')).toBe(listeners);
    await Promise.all([closing, dev.shutdown()]);
    expect(process.listenerCount('SIGINT')).toBe(listeners - 1);
    expect(fs.existsSync(dev.browserLinkPath)).toBe(false);
    expect(await probePort(port), 'the port is free right after shutdown').toBe(false);
  });

  it('honors explicit Node selection over a native environment and refuses invalid engine names', async () => {
    await dev.shutdown();
    vi.stubEnv('MOSETTA_DEV_RUNTIME', 'workerd');
    vi.stubEnv('MOSETTA_WORKERD_BINARY', path.join(contentRoot, 'missing-executor'));
    vi.stubEnv('MOSETTA_WORKERD_SHA256', undefined);
    const options = { root, contentRoot, port: 0, sandbox: false, typecheck: false, ...nodeBinding };
    let portable;
    try {
      await expect(startDev({ ...options, runtime: 'unknown' })).rejects.toThrow(/workerd.*node.*auto/);
      portable = await startDev({ ...options, runtime: 'node' });
      expect(portable.runtime).toBe('node');
      const response = await fetch(portable.origin);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('pageContent');
    } finally {
      vi.unstubAllEnvs();
      await portable?.shutdown();
    }
  }, COLD_BUILD_TIMEOUT);

  it('rejects incomplete artifact settings in auto mode without falling back to Node', async () => {
    await dev.shutdown();
    const before = process.listenerCount('SIGTERM');
    vi.stubEnv('MOSETTA_DEV_RUNTIME', undefined);
    vi.stubEnv('MOSETTA_WORKERD_BINARY', path.join(contentRoot, 'missing-executor'));
    vi.stubEnv('MOSETTA_WORKERD_SHA256', undefined);
    let unexpected;
    try {
      const start = startDev({ root, contentRoot, port, typecheck: false, ...nodeBinding });
      await expect(start.then(handle => { unexpected = handle; })).rejects.toThrow('MOSETTA_WORKERD_SHA256');
      expect(await probePort(port)).toBe(false);
      expect(process.listenerCount('SIGTERM')).toBe(before);
      expect(fs.existsSync(dev.browserLinkPath)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await unexpected?.shutdown();
    }
  });
});
