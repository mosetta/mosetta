import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workerdOptions } from './worker-command.mjs';

const directory = fileURLToPath(new URL('.', import.meta.url));
const env = { PLATFORM_DOMAIN: 'test.invalid', PROJECTS_DOMAIN: 'sites.invalid' };
const selected = {
  MOSETTA_WORKERD_BINARY: '/opt/workerd',
  MOSETTA_WORKERD_SHA256: 'AB'.repeat(32),
};
const rawFetch = globalThis.fetch;
let dir;
let entry;
let vpsInputs;
let startWorkerdHost, workerPolicy;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'workerd-main-'));
  entry = join(dir, 'workerd-entry.mjs');
  const { build } = createRequire(new URL('../../../packages/vps/package.json', import.meta.url))('esbuild');
  const { metafile } = await build({
    entryPoints: [join(directory, 'workerd-entry.mjs')],
    bundle: true, minify: true, format: 'esm', platform: 'node', metafile: true,
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' },
    external: ['@mosetta/node-host'], outfile: entry,
  });
  vpsInputs = Object.keys(metafile.inputs)
    .map(path => path.replaceAll('\\', '/'))
    .filter(path => /(^|\/)packages\/vps\/src\//.test(path))
    .map(path => path.split('/').at(-1));
  const isolate = join(directory, '../../../packages/isolate');
  const installed = join(dir, 'node_modules/@mosetta/isolate');
  await cp(join(isolate, 'package.json'), join(installed, 'package.json'));
  await cp(join(isolate, 'src'), join(installed, 'src'), { recursive: true });
  const host = join(directory, '../../../packages/node-host');
  const target = join(dir, 'node_modules/@mosetta/node-host');
  await cp(join(host, 'package.json'), join(target, 'package.json'));
  await cp(join(host, 'src'), join(target, 'src'), { recursive: true });
  ({ startWorkerdHost, workerPolicy } = await import(pathToFileURL(entry).href));
});
after(async () => { if (dir) await rm(dir, { recursive: true }); });

test('the Node bundle imports the host and shared policy without the legacy worker stack', () => {
  assert.ok(vpsInputs.includes('vpsHostHandler.ts'));
  assert.ok(vpsInputs.includes('isolatePolicy.ts'));
  const legacy = [
    'vpsMainWorker.ts', 'isolatePool.ts', 'isolateMaterializer.ts', 'isolateCircuitBreaker.ts',
    'capabilityBridge.ts', 'capabilityHandlers.ts',
  ];
  assert.deepEqual(vpsInputs.filter(name => /^(deno|edgeRuntime)/.test(name) || legacy.includes(name)), []);
});

test('operator overrides validate resource budgets and the mounted executable', () => {
  assert.deepEqual(workerdOptions({ ...selected, MOSETTA_VPS_RUNTIME: 'workerd' }), workerdOptions(selected));
  assert.deepEqual(workerdOptions({
    ...selected, MOSETTA_WORKERD_PROCESSES: '3', MOSETTA_WORKERD_MAX_SUBREQUESTS: '80', MOSETTA_WORKERD_CPU_MS: '100',
    MOSETTA_WORKERD_STARTUP_CPU_MS: '1000', MOSETTA_WORKERD_MEMORY_MB: '64',
    MOSETTA_WORKERD_MAX_WARM: '4', MOSETTA_WORKERD_MAX_ACTIVE: '5', MOSETTA_WORKERD_TIMEOUT_MS: '2500',
  }), {
    binary: selected.MOSETTA_WORKERD_BINARY, sha256: selected.MOSETTA_WORKERD_SHA256.toLowerCase(),
    processes: 3, maxSubrequests: 80, cpuMs: 100, startupCpuMs: 1000, memoryMb: 64, maxWarm: 4, maxActive: 5, timeoutMs: 2500,
  });
  for (const [k, v] of Object.entries({
    MOSETTA_VPS_RUNTIME: 'unexpected', MOSETTA_WORKERD_BINARY: 'relative/path',
    MOSETTA_WORKERD_SHA256: '0'.repeat(63), MOSETTA_WORKERD_MEMORY_MB: '0',
    MOSETTA_WORKERD_CPU_MS: '0', MOSETTA_WORKERD_STARTUP_CPU_MS: '-1', MOSETTA_WORKERD_PROCESSES: '1.5',
    MOSETTA_WORKERD_MAX_SUBREQUESTS: '-1', MOSETTA_WORKERD_MAX_ACTIVE: '1e3', MOSETTA_WORKERD_TIMEOUT_MS: '0',
  })) assert.throws(() => workerdOptions({ ...selected, [k]: v }), new RegExp(k));
});

test('the installed loader and bundled executable reject an unverified binary without logging its path', async () => {
  const { WorkerdLoader } = await import(pathToFileURL(join(dir, 'node_modules/@mosetta/node-host/src/index.mjs')).href);
  const loader = new WorkerdLoader({ ...workerdOptions(selected), binary: entry });
  try { await assert.rejects(loader.ready(), /pinned workerd binary/); }
  finally { await loader.dispose(); }
  const child = spawnSync(process.execPath, [entry], {
    env: { ...selected, MOSETTA_WORKERD_BINARY: entry }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr.trim(), 'Workerd host startup failed');
});

function fakeLoader() {
  return {
    opened: 0, closed: 0,
    async ready() { this.opened++; },
    async dispose() { this.closed++; },
  };
}
const origin = host => 'http://127.0.0.1:' + host.server.address().port;

test('real VPS handler owns the loader, loopback and health with no HTTP capability endpoint', async () => {
  const loader = fakeLoader();
  const host = await startWorkerdHost(env, loader, { port: 0 });
  try {
    assert.equal(loader.opened, 1);
    assert.equal(host.server.address().address, '127.0.0.1');
    const r = await rawFetch(origin(host) + '/__mosetta_vps_health__');
    assert.equal((await r.json()).ok, true);
    const internal = await fetch('https://api.test.invalid/__mosetta_vps_health__');
    assert.equal((await internal.json()).mode, 'vps');
    const cap = await rawFetch(origin(host) + '/__mosetta_vps_cap__', { method: 'POST' });
    assert.equal(cap.status, 404);
    await cap.text();
  } finally { await Promise.all([host.close(), host.close()]); }
  assert.equal(loader.closed, 1);
  assert.equal(globalThis.fetch, rawFetch);
});

test('the Compose host listens on all interfaces only with an explicit bind setting', async () => {
  for (const address of ['0.0.0.0', 'invalid']) {
    const host = await startWorkerdHost({ MOSETTA_WORKER_BIND: address }, fakeLoader(), {
      port: 0,
      createHandler: (_, runtime) => Object.assign(() => new Response(null), {
        internalFetch: runtime.fetchImpl, dispose: () => runtime.loader.dispose(),
      }),
    });
    try { assert.equal(host.server.address().address, address === '0.0.0.0' ? address : '127.0.0.1'); }
    finally { await host.close(); }
  }
});

test('failed readiness releases the loader and leaves global fetch alone', async () => {
  const loader = fakeLoader();
  loader.ready = async () => { throw new Error('Rejected'); };
  await assert.rejects(startWorkerdHost(env, loader, { port: 0 }), /Rejected/);
  assert.equal(loader.closed, 1);
  assert.equal(globalThis.fetch, rawFetch);
});

async function fixture(t, handle, options = {}) {
  const loader = fakeLoader();
  const host = await startWorkerdHost(env, loader, {
    port: 0, ...options,
    createHandler: (_, runtime) => Object.assign(req => handle(req, runtime), {
      internalFetch: runtime.fetchImpl, dispose: () => runtime.loader.dispose(),
    }),
  });
  t.after(() => host.close());
  return { ...host, loader, url: origin(host) };
}

test('the proxy can reuse a connection after the default Node idle deadline without replaying a POST', {
  timeout: 15_000,
}, async t => {
  let posts = 0;
  const { url, server } = await fixture(t, req => {
    if (req.method === 'POST') posts++;
    return new Response(null, { status: 204 });
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  async function send(method) {
    const req = request(url, { agent, method });
    const answer = once(req, 'response');
    req.end();
    const [res] = await answer;
    res.resume();
    await once(res, 'end');
    assert.equal(res.statusCode, 204);
    return req.reusedSocket;
  }
  assert.equal(await send('GET'), false);
  await new Promise(resolve => setTimeout(resolve, 6500));
  assert.equal(await send('POST'), true);
  assert.equal(posts, 1);
  assert.ok(server.keepAliveTimeout > 120_000);
});

test('streams the inbound body, preserves host, cookies and status and filters hop headers', { timeout: 5000 }, async t => {
  const first = Promise.withResolvers();
  const { url } = await fixture(t, async req => {
    const reader = req.body.getReader();
    const chunk = await reader.read();
    first.resolve(Buffer.from(chunk.value).toString());
    const rest = await reader.read();
    const headers = new Headers({ connection: 'x-remove', 'x-remove': 'unused' });
    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Path=/');
    return Response.json({
      url: req.url, rest: Buffer.from(rest.value).toString(), type: req.headers.get('content-type'),
      trailer: req.headers.has('transfer-encoding'), connection: req.headers.has('connection'),
    }, { headers, status: 201 });
  });
  const client = request(url + '/echo?test=yes', {
    method: 'POST', headers: { host: 'tenant.sites.invalid', 'content-type': 'text/plain' },
  });
  t.after(() => client.destroy());
  const response = once(client, 'response');
  client.write('one');
  assert.equal(await first.promise, 'one');
  client.end('two');
  const [res] = await response;
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);
  assert.equal(res.headers['x-remove'], undefined);
  let text = '';
  for await (const chunk of res) text += chunk;
  assert.deepEqual(JSON.parse(text), {
    url: 'http://tenant.sites.invalid/echo?test=yes', rest: 'two', type: 'text/plain',
    trailer: false, connection: false,
  });
});

test('outgoing SSE is incremental and a disconnect aborts the request and cancels the stream', { timeout: 5000 }, async t => {
  const aborted = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { url } = await fixture(t, req => {
    req.signal.addEventListener('abort', aborted.resolve);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: one\n\n')); },
      cancel() { cancelled.resolve(); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const r = await rawFetch(url);
  const reader = r.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: one\n\n');
  await reader.cancel();
  await Promise.all([aborted.promise, cancelled.promise]);
});

test('HEAD discards the body and uncaught exceptions are redacted', async t => {
  let cancellations = 0;
  const { url } = await fixture(t, req => {
    if (req.method !== 'HEAD') throw new Error('must stay private');
    return new Response(new ReadableStream({ cancel() { cancellations++; } }), { headers: { 'content-length': '10' } });
  });
  const head = await rawFetch(url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');
  assert.equal(cancellations, 1);
  const failed = await rawFetch(url);
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), 'Internal Server Error');
});

test('shutdown allows waitUntil to drain before disposing the loader', { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers();
  const { url, close, loader } = await fixture(t, (_, rt) => {
    rt.waitUntil(gate.promise);
    return new Response('ok');
  });
  assert.equal(await (await rawFetch(url)).text(), 'ok');
  const shuttingDown = close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loader.closed, 0);
  gate.resolve();
  await shuttingDown;
  assert.equal(loader.closed, 1);
});

test('shutdown deadline cuts a stalled response and releases workers', { timeout: 5000 }, async t => {
  const { url, close, loader } = await fixture(t, () => new Response(new ReadableStream(), {
    headers: { 'content-type': 'text/event-stream' },
  }), { drainMs: 100 });
  const stream = await rawFetch(url);
  const body = assert.rejects(stream.text());
  await close();
  await body;
  assert.equal(loader.closed, 1);
});

test('retains the platform budgets and isolates trusted assistant streams within operator ceilings', () => {
  const request = new Request('https://test.invalid/', { headers: { accept: 'text/event-stream' } });
  const name = 'sys:@mosetta/assistant@0.0.40:abcd';
  assert.deepEqual(workerPolicy({})('', name, request), {
    group: 'trusted', cpuMs: 30000, timeoutMs: 600000, fresh: true,
  });
  assert.deepEqual(workerPolicy({ cpuMs: 100, timeoutMs: 2000 })('', name, request), {
    group: 'trusted', cpuMs: 100, timeoutMs: 2000, fresh: true,
  });
  assert.deepEqual(workerPolicy({})('site', 'prj:site:app:abcd', request), {});
  const editor = '@mosetta/editor@0.0.177:' + 'a'.repeat(22);
  const policy = workerPolicy({});
  assert.deepEqual(policy('sys', 'sys:' + editor, request), { warmOverlap: true });
  for (const other of ['sys:' + editor + ':extra', 'prj:site:sa:' + editor, 'sys:telemetry:normalize']) {
    assert.deepEqual(policy('sys', other, request), {});
  }
});

test('dynamic worker can only reach the public network through the VPS host', {
  skip: !process.env.MOSETTA_WORKERD_BINARY,
}, async () => {
  const { WorkerdLoader } = await import('@mosetta/node-host');
  const pool = new WorkerdLoader(workerdOptions(process.env));
  const requests = [];
  // The trusted host captures a fake network. No external connection is made.
  const publicFetch = async request => {
    requests.push(request.url);
    return new Response('fixture');
  };
  let host;
  try {
    host = await startWorkerdHost(env, pool, { port: 0, publicFetch });
    const stub = pool.load({
      compatibilityDate: '2024-11-01',
      mainModule: 'probe.js',
      modules: { 'probe.js': `export default {async fetch(_req, _env, ctx) {
        const statuses = [];
        for (const url of ctx.props.targets) statuses.push((await fetch(url)).status);
        return Response.json(statuses);
      }}` },
    });
    const targets = [
      'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.5/',
      'http://192.168.1.1/', 'http://172.16.0.1/', 'http://[fc00::1]/', 'http://foo.internal/', 'http://foo.local/',
    ];
    const entrypoint = stub.getEntrypoint(undefined, { props: { targets: [...targets, 'https://example.org/'] } });
    const result = await entrypoint.fetch(new Request('https://test.invalid/'));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), [...targets.map(() => 403), 200]);
    assert.deepEqual(requests, ['https://example.org/']);
  } finally {
    try { if (host) await host.close(); else await pool.dispose(); }
    finally { globalThis.fetch = rawFetch; }
  }
});

test('private subscriptions use a distinct listener and do not hold shutdown open', async () => {
  const app = async () => new Response('public');
  app.internalFetch = rawFetch;
  app.dispose = async () => {};
  app.clusterFetch = req => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(req.headers.get('x-mosetta-node')));
    },
  }), { headers: { 'x-mosetta-session': 'session' } });
  const result = await startWorkerdHost({ MOSETTA_CLUSTER_ROLE: 'primary' }, { async ready() {} }, {
    port: 0, clusterPort: 0, createHandler: () => app,
  });
  const endpoint = server => 'http://127.0.0.1:' + server.address().port + '/cluster/events';
  try {
    assert.equal(await (await rawFetch(endpoint(result.server))).text(), 'public');
    const stream = await rawFetch(endpoint(result.cluster), { headers: { 'x-mosetta-node': 'peer' } });
    assert.equal(stream.headers.get('x-mosetta-session'), 'session');
    assert.equal(new TextDecoder().decode((await stream.body.getReader().read()).value), 'peer');
  } finally {
    const started = Date.now();
    await result.close();
    assert.ok(Date.now() - started < 2500);
  }
});

test('missing filesystem mount stops startup instead of serving empty buckets', async () => {
  let disposed = false;
  await assert.rejects(startWorkerdHost({ MOSETTA_CLUSTER_ROLE: 'primary', MOSETTA_STORAGE_ROOT: dir },
    { async dispose() { disposed = true; } }, { port: 0, clusterPort: 0 }), /sealed/);
  assert.equal(disposed, true);
});

test('a remaining import receipt cannot recreate a missing live object index', async () => {
  const root = await mkdtemp(join(dir, 'lost-index-'));
  await writeFile(join(root, '.sealed.json'), '{}');
  await assert.rejects(startWorkerdHost({ MOSETTA_CLUSTER_ROLE: 'primary', MOSETTA_STORAGE_ROOT: root },
    { async dispose() {} }, { port: 0, clusterPort: 0 }), /sealed/);
});

test('a deployment can opt into project copies without promotion to trusted profiles', () => {
  const req = new Request('https://test.invalid/');
  const digest = 'a'.repeat(22);
  const action = 'prj:shop:sa:@acme/catalog@1.0.0:' + digest;
  const page = 'prj:shop:site:@mosetta/editor@0.0.177/page/ssr:' + digest;
  const learned = '+rl:+rc:' + 'x'.repeat(16);
  const enabled = workerPolicy({}, { MOSETTA_WORKERD_PROJECT_COPIES: '1' });
  for (const name of [action, page, page + learned, 'prj:shop:sa:catalog@1.0.0:' + digest]) {
    assert.deepEqual(workerPolicy({})('shop', name, req), {});
    assert.deepEqual(workerPolicy({}, { MOSETTA_WORKERD_PROJECT_COPIES: 'true' })('shop', name, req), {});
    assert.deepEqual(enabled('shop', name, req), { warmOverlap: true });
    assert.deepEqual(enabled('other', name, req), {});
  }
  for (const name of [
    action + learned, action + ':extra', action.replace('1.0.0', 'live'), action.slice(0, -1),
    action.replace('@acme/catalog', '@mosetta/editor'), page + '+o:override',
    page.replace(':site:', ':site-preview:'), page.replace('/ssr:', '/server:'), page.replace('shop', ''),
    'sys:telemetry:normalize', 'once:' + digest,
  ]) assert.deepEqual(enabled('shop', name, req), {});
  const stream = new Request('https://test.invalid/', { headers: { accept: 'text/event-stream' } });
  assert.deepEqual(enabled('shop', 'prj:shop:sa:@mosetta/assistant@1.0.0:' + digest, stream),
    { group: 'trusted', cpuMs: 30000, timeoutMs: 600000, fresh: true });
});

test('overlapping copies isolate projects and versions and retire interrupted instances', {
  skip: !process.env.MOSETTA_WORKERD_BINARY,
}, async t => {
  const { WorkerdLoader } = await import('@mosetta/node-host');
  const pool = new WorkerdLoader({
    ...workerdOptions(process.env), processes: 1, maxWarm: 7, perSite: 2, maxSubrequests: 1,
    policy: workerPolicy({}, { MOSETTA_WORKERD_PROJECT_COPIES: '1' }),
  });
  t.after(() => pool.dispose());
  pool.setPublicFetch(async () => new Response('allowed'));
  const source = { mainModule: 'guest.js', modules: { 'guest.js': `
    let id, prior;
    export default { async fetch(req, env, ctx) {
      id ??= crypto.randomUUID();
      let leaked = false;
      if (prior) try { await prior.query('select 1'); leaked = true; } catch {}
      prior = ctx.props.bindings.DATABASE;
      const query = await prior.query('select 1');
      const call = async () => {
        try { return await (await fetch(req.url)).text(); } catch { return 'blocked'; }
      };
      return Response.json([id, leaked, query, await call(), await call()]);
    } }
  ` } };
  const run = async (site, marker, version = '1.0.0') => {
    const name = 'prj:' + site + ':sa:@acme/catalog@' + version + ':' + 'x'.repeat(22);
    const props = { bindings: { DATABASE: { query: () => marker } } };
    return pool.get(name, () => source).getEntrypoint(undefined, { props }).fetch(new Request('https://test.invalid/'));
  };
  async function check(response, marker) {
    const [id, ...result] = await response.json();
    assert.deepEqual(result, [false, marker, 'allowed', 'blocked']);
    return id;
  }
  const primary = await run('shop', 'first');
  const copy = await run('shop', 'second');
  assert.equal((await run('shop', 'busy', '1.0.1')).status, 503);
  const other = await check(await run('other', 'third'), 'third');
  const id = await check(copy, 'second');
  assert.equal(await check(await run('shop', 'reuse'), 'reuse'), id);
  await (await run('shop', 'cancel')).body.cancel();
  const replacement = await check(await run('shop', 'replacement'), 'replacement');
  const changed = await check(await run('shop', 'release', '1.0.1'), 'release');
  assert.equal(new Set([other, id, replacement, changed, await check(primary, 'first')]).size, 5);
  assert.equal(pool.activeCapabilityCount, 0);
  assert.equal(pool.snapshot().active, 0);
});

test('the public window reports queue time and never intercepts cluster calls or replays a write', async t => {
  const loader = fakeLoader();
  const calls = [];
  const cluster = [];
  const app = await startWorkerdHost({ ...env, MOSETTA_CLUSTER_ROLE: 'primary', MOSETTA_VPS_REQUEST_WINDOW: '1' },
    loader, {
      port: 0, clusterPort: 0,
      createHandler: (_, runtime) => Object.assign(async req => {
        calls.push(await req.text());
        return new Response('saved', { headers: { 'server-timing': 'render;dur=5' } });
      }, {
        clusterFetch: async req => {
          cluster.push(await req.text());
          return new Response('private');
        },
        internalFetch: runtime.fetchImpl, dispose: () => runtime.loader.dispose(),
      }),
    });
  t.after(() => app.close());
  async function send(server) {
    const req = request({
      host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/server-action/test',
      headers: { host: 'project.sites.invalid', 'content-length': '5' },
    });
    const response = once(req, 'response');
    req.end('order');
    const [res] = await response;
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return [res.headers['server-timing'], Buffer.concat(chunks).toString()];
  }
  assert.deepEqual(await send(app.server), ['render;dur=5, vpsQueue;dur=0', 'saved']);
  assert.deepEqual(await send(app.cluster), [undefined, 'private']);
  assert.deepEqual(calls, ['order']);
  assert.deepEqual(cluster, ['order']);
});
