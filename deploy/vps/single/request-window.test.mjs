import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { requestWindow } from './request-window.mjs';

const env = { PROJECTS_DOMAIN: 'sites.test', MOSETTA_VPS_REQUEST_WINDOW: '1' };
const navigation = (site = 'one', signal) => new Request('https://' + site + '.sites.test/', {
  headers: { accept: 'text/html' }, signal,
});
const noop = () => {};
function fill(run) {
  const holds = Array.from({ length: 8 }, () => Promise.withResolvers());
  const work = holds.map(h => run(navigation(), () => h.promise, noop));
  return { holds, finish: () => { for (const h of holds) h.resolve(); return Promise.all(work); } };
}

test('request smoothing is opt in and skips subscriptions, assets, uploads and unrelated domains', async () => {
  assert.equal(requestWindow({}), undefined);
  assert.equal(requestWindow({ ...env, MOSETTA_VPS_REQUEST_WINDOW: '0' }), undefined);
  assert.throws(() => requestWindow({ ...env, MOSETTA_VPS_REQUEST_WINDOW: '2' }), /configuration/);
  assert.throws(() => requestWindow({ ...env, PROJECTS_DOMAIN: '' }), /configuration/);
  const run = requestWindow(env);
  const { finish } = fill(run);
  const url = 'https://one.sites.test/api/server-action/a';
  const html = { headers: { accept: 'text/html' } };
  for (const req of [
    new Request(url), new Request('https://other-sites.test', html),
    new Request('https://one.sites.test/__mosetta_vps_health__', html),
    new Request(url, { method: 'PUT' }), new Request(url, { method: 'POST', body: 'x' }),
    new Request(url, { method: 'POST', headers: { 'content-length': '65537' } }),
    new Request(url, { headers: { accept: 'text/html, text/event-stream' } }),
    new Request('https://one.sites.test/upload', { method: 'POST', headers: { 'content-length': '1' } }),
  ]) assert.equal(await run(req, x => x, () => assert.fail('unexpected timing')), req);
  await finish();
});

test('one grant per request, alternating queued sites before any request body is read', async () => {
  const run = requestWindow(env);
  const { holds, finish } = fill(run);
  const order = [], waits = [];
  const body = new Request('https://two.sites.test/api/server-action/x', {
    method: 'POST', headers: { 'content-length': '3' }, body: 'abc',
  });
  const calls = [navigation(), navigation(), body].map((req, i) =>
    run(req, async x => { order.push(i); return x.text(); }, ms => waits.push(ms)));
  assert.equal(body.bodyUsed, false);
  assert.deepEqual(order, []);
  holds[0].resolve();
  assert.deepEqual(await Promise.all(calls), ['', '', 'abc']);
  assert.deepEqual(order, [0, 2, 1]);
  assert.equal(waits.length, 3);
  assert(waits.every(ms => ms >= 0));
  await finish();
});

test('a cancelled turn never dispatches and a handler error releases its turn', async () => {
  const run = requestWindow(env);
  const { holds, finish } = fill(run);
  const controller = new AbortController();
  const cancelled = run(navigation('one', controller.signal), () => assert.fail(), noop);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const error = new Error('signed action failed');
  const failed = run(navigation(), () => { throw error; }, noop);
  const next = run(navigation(), () => 42, noop);
  holds[0].resolve();
  await assert.rejects(failed, error);
  assert.equal(await next, 42);
  await finish();
});

test('headers release a turn even with a pending SSE body and a full queue cannot grow', async () => {
  const run = requestWindow(env);
  const { holds, finish } = fill(run);
  const stream = new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
  const requests = Array.from({ length: 32 }, (_, i) => run(navigation(), () => i ? i : stream, noop));
  assert.equal(await run(navigation(), () => 'overflow', () => assert.fail()), 'overflow');
  holds[0].resolve();
  assert.equal((await Promise.all(requests))[31], 31);
  await stream.body.cancel();
  await finish();
});

test('slow calls and expired waits cannot block recursive requests or replay work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = requestWindow(env);
  const { finish } = fill(run);
  let count = 0;
  const work = Array.from({ length: 12 }, () => run(navigation(), () => ++count, noop));
  t.mock.timers.tick(501);
  await tick();
  await Promise.all(work);
  assert.equal(count, 12);
  await finish();
  const again = fill(run);
  const last = run(navigation(), () => ++count, noop);
  assert.equal(count, 12);
  await again.finish();
  assert.equal(await last, 13);
});

test('the queue distinguishes overflow, early release and expired waits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bus = channel('mosetta.vps.window');
  const events = [];
  const listen = item => events.push(item);
  bus.subscribe(listen);
  t.after(() => bus.unsubscribe(listen));
  const run = requestWindow(env);
  const { finish } = fill(run);
  const extra = Array.from({ length: 33 }, () => run(navigation(), noop, noop));
  t.mock.timers.tick(501);
  await Promise.all(extra);
  await finish();
  const count = kind => events.filter(e => e.kind === kind).length;
  assert.equal(count('overflow'), 1);
  assert.equal(count('entered'), 16);
  assert.equal(count('released'), 8);
  assert.equal(count('expired'), 24);
  for (const e of events) {
    assert.deepEqual(Object.keys(e), ['kind', 'ms']);
    assert(e.ms >= 0);
  }
});
