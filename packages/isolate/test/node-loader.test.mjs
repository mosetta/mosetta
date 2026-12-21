import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capability, createLoader, NodeWorkerLoader } from '@mosetta/isolate/loader';

const request = signal => new Request('https://worker.invalid/', { signal });
const source = body => ({ mainModule: 'main.js', modules: { 'main.js': body } });
const ok = source('export default { fetch() { return new Response("ok"); } }');

test('concurrent cold calls share one graph and have separate scopes and admission limits', async t => {
  const loader = createLoader({ engine: 'node', maxActive: 2, perSite: 2, maxRequestsPerProcess: 2 });
  t.after(() => loader.dispose());
  assert.ok(loader instanceof NodeWorkerLoader);
  const a = Promise.withResolvers();
  let factories = 0;
  const entry = loader.get('shared', async () => {
    factories++;
    await a.promise;
    return ok;
  }).getEntrypoint();
  const first = entry.fetch(request());
  const second = entry.fetch(request());
  assert.equal((await entry.fetch(request())).status, 503);
  a.resolve();
  for (const response of await Promise.all([first, second])) assert.equal(await response.text(), 'ok');
  assert.equal(factories, 1);
  assert.equal(await (await entry.fetch(request())).text(), 'ok');
  assert.equal(factories, 2);
  assert.equal(loader.snapshot().rotations, 1);
  assert.equal(loader.snapshot().rejected, 1);
  loader.forget('shared');
  assert.deepEqual(loader.warmIsolateKeys(), []);
});

test('abort before startup does not invoke a factory, and dispose cancels late factories', async () => {
  const loader = new NodeWorkerLoader();
  const delayed = Promise.withResolvers();
  let starts = 0;
  const entry = loader.get('delayed', () => { starts++; return delayed.promise; }).getEntrypoint();
  await assert.rejects(entry.fetch(request(AbortSignal.abort())), { name: 'AbortError' });
  assert.equal(starts, 0);
  const rejected = assert.rejects(entry.fetch(request()), { name: 'AbortError' });
  await Promise.resolve();
  await Promise.all([loader.dispose(), loader.dispose(), rejected]);
  delayed.resolve(ok);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loader.snapshot().starts, 0);
  assert.equal(loader.snapshot().active, 0);
  assert.deepEqual(loader.snapshot().workers, []);
  await assert.rejects(loader.ready(), /disposed/);
});

test('aborting in-flight host fetch revokes authority and interrupts the host request', async t => {
  const loader = new NodeWorkerLoader();
  t.after(() => loader.dispose());
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const service = capability({
    async fetch(req) {
      started.resolve(req.signal);
      await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }));
      return new Response('late');
    },
  });
  const guest = loader.load(source('export function fetch(req, env, ctx) { return ctx.props.bindings.service.fetch(req); }'));
  const entry = guest.getEntrypoint(undefined, { props: { bindings: { service } } });
  const response = entry.fetch(request(controller.signal));
  const signal = await started.promise;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.equal(loader.activeCapabilityCount, 0);
  assert.equal(loader.snapshot().active, 0);
});

test('startup and request CPU budgets terminate stalled threads without replay', async t => {
  const events = [];
  const loader = new NodeWorkerLoader({
    startupCpuMs: 200, cpuMs: 40, timeoutMs: 3500, threshold: 1,
    onLimit: (kind, key) => events.push([kind, key]),
  });
  t.after(() => loader.dispose());
  for (const [key, body] of [
    ['startup', 'while (true) {}'],
    ['request', 'export function fetch() { while (true) {} }'],
  ]) {
    const entry = loader.get(key, () => source(body)).getEntrypoint();
    const response = await entry.fetch(request());
    assert.equal(response.status, 546);
    assert.match(await response.text(), /cpu/i);
    assert.equal((await entry.fetch(request())).status, 503);
    assert.equal(loader.warmIsolateCount, 0);
  }
  assert.deepEqual(events, [['cpu', 'startup'], ['cpu', 'request']]);
});

test('outbound budgets are per request and null denies even an installed host transport', async t => {
  const events = [];
  const loader = new NodeWorkerLoader({ maxSubrequests: 1, onLimit: (kind, key) => events.push([kind, key]) });
  t.after(() => loader.dispose());
  let sent = 0;
  loader.setPublicFetch(async () => new Response(String(++sent)));
  const code = source(`export default { async fetch(req) {
    await (await fetch(req)).text();
    return fetch(req);
  }}`);
  const entry = loader.get('metered', () => code).getEntrypoint();
  await assert.rejects(entry.fetch(request()), { code: 'SUBREQUEST_LIMIT_EXCEEDED' });
  await assert.rejects(entry.fetch(request()), { code: 'SUBREQUEST_LIMIT_EXCEEDED' });
  assert.equal(sent, 2);
  assert.deepEqual(events, [['subrequests', 'metered'], ['subrequests', 'metered']]);
  const blocked = loader.load({ ...code, globalOutbound: null }).getEntrypoint();
  await assert.rejects(blocked.fetch(request()), /not permitted/);
  assert.equal(sent, 2);
});
