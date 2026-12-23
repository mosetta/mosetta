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

const paced = { ...env, MOSETTA_VPS_SLOW_STARTS: '1' };
const action = (name = 'write', site = 'one', signal) =>
  new Request('https://' + site + '.sites.test/api/server-action/' + name, {
    method: 'POST', headers: { 'content-length': '3' }, body: 'abc', signal,
  });

test('slow action pacing is opt-in and leaves fast and unrelated work eligible', async t => {
  assert.throws(() => requestWindow({ ...env, MOSETTA_VPS_SLOW_STARTS: 'bad' }), /configuration/);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const run = requestWindow(paced), hold = Promise.withResolvers();
  const active = [action(), action()].map(req => run(req, () => hold.promise, noop));
  assert.equal(await run(action(), () => 123, noop), 123);
  now = 125;
  const body = action('write?query=ignored');
  const waits = [];
  const wait = run(body, r => r.text(), ms => waits.push(ms));
  await tick();
  assert.equal(body.bodyUsed, false);
  assert.equal(await run(action('read'), () => 7, noop), 7);
  assert.equal(await run(action('write', 'two'), () => 9, noop), 9);
  assert.equal(await run(navigation(), () => 11, noop), 11);
  now = 345;
  hold.resolve();
  assert.equal(await wait, 'abc');
  assert.deepEqual(waits, [220]);
  await Promise.all(active);
});

test('aborts and throws do not drop a sibling or dispatch a cancelled request', async () => {
  const run = requestWindow(paced), hold = Promise.withResolvers();
  const active = Array.from({ length: 7 }, () => run(navigation(), () => hold.promise, noop));
  const ctl = new AbortController();
  const cancelled = run(action('write', 'one', ctl.signal), () => assert.fail(), noop);
  ctl.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const started = [];
  const failed = run(action(), () => { started.push(1); throw Error('expected'); }, noop);
  const next = run(navigation(), () => { started.push(2); return 5; }, noop);
  assert.deepEqual(started, []);
  hold.resolve();
  await assert.rejects(failed, /expected/);
  assert.equal(await next, 5);
  assert.deepEqual(started, [1, 2]);
  await Promise.all(active);
});

test('a nested action can progress after the pacing deadline with exactly one attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = requestWindow(paced), hold = Promise.withResolvers();
  const active = Array.from({ length: 6 }, () => run(navigation(), () => hold.promise, noop));
  let attempts = 0;
  const parent = run(navigation(), () => run(action(), () => ++attempts, noop), noop);
  t.mock.timers.tick(3599);
  await tick();
  assert.equal(attempts, 0);
  t.mock.timers.tick(1);
  assert.equal(await parent, 1);
  hold.resolve();
  await Promise.all(active);
  assert.equal(attempts, 1);
});

test('overflow keeps the ordinary checks; counter labels never contain route data', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [], bus = channel('mosetta.vps.window');
  const take = e => events.push(e);
  bus.subscribe(take);
  t.after(() => bus.unsubscribe(take));
  const run = requestWindow(paced), hold = Promise.withResolvers();
  const active = Array.from({ length: 7 }, () => run(navigation(), () => hold.promise, noop));
  let grants = 0;
  const delayed = Array.from({ length: 32 }, () => run(action('private'), () => ++grants, noop));
  assert.equal(grants, 0);
  const result = await run(action('private'), () => new Response(null, { status: 403 }), noop);
  assert.equal(result.status, 403);
  assert.equal(events.filter(e => e.kind === 'spill').length, 1);
  hold.resolve();
  await Promise.all([...active, ...delayed]);
  assert.equal(grants, 32);
  assert.doesNotMatch(JSON.stringify(events), /private|one|sites/);
  assert(events.every(e => Object.keys(e).length === 2 && Number.isFinite(e.ms)));
});

test('time waiting for the host window does not count as work on a slow action', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = requestWindow(paced);
  const bus = channel('mosetta.vps.window'), reasons = [];
  const record = ({kind,ms}) => {
    if (kind === 'pacedSite' || kind === 'pacedAction') reasons.push([kind,ms]);
  };
  bus.subscribe(record);
  t.after(() => bus.unsubscribe(record));
  const reads = Promise.withResolvers(), writes = Promise.withResolvers();
  const active = Array.from({ length: 8 }, (_, i) => run(navigation(i < 4 ? 'one' : 'two'), () => reads.promise, noop));
  const entered = [], delayed = [];
  const issue = i => run(action(), () => {
    entered.push(i);
    return writes.promise;
  }, ms => delayed.push(ms));
  const pending = [issue(1), issue(2)];
  now = 125;
  pending.push(issue(3));
  assert.deepEqual(entered, []);
  reads.resolve();
  await tick();
  assert.deepEqual(entered, [1, 2, 3]);
  now = 240;
  pending.push(issue(4));
  assert.deepEqual(entered, [1, 2, 3, 4]);
  now = 250;
  pending.push(issue(5));
  assert.deepEqual(entered, [1, 2, 3, 4]);
  now = 300;
  writes.resolve();
  await Promise.all([...active, ...pending]);
  assert.deepEqual(entered, [1, 2, 3, 4, 5]);
  assert.deepEqual(delayed, [125, 125, 0, 0, 50]);
  assert.deepEqual(reasons, [['pacedAction', 50]]);
});

test('a wider host window admits ten calls across sites and still reserves at most seven per site', async t => {
  const widen = value => requestWindow({ ...paced, MOSETTA_VPS_REQUEST_CONCURRENCY: value });
  for (const value of ['0', '33', '-1', '1.5', '2e1', ' 8', '', '010', 'NaN']) {
    assert.throws(() => widen(value), /concurrency configuration/);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = widen('10'), events = [], bus = channel('mosetta.vps.window');
  const collect = e => events.push(e);
  bus.subscribe(collect);
  t.after(() => bus.unsubscribe(collect));
  const held = Promise.withResolvers();
  const started = [];
  const issue = site => run(navigation(site), () => { started.push(site); return held.promise; }, noop);
  const all = [...Array.from({ length: 8 }, () => issue('one')), ...Array.from({ length: 4 }, () => issue('two'))];
  assert.deepEqual(started, [...Array(7).fill('one'), ...Array(3).fill('two')]);
  held.resolve();
  await Promise.all(all);
  assert.equal(started.length, 12);
  assert.equal(events.filter(e => e.kind === 'entered').length, 12);
  assert.equal(events.filter(e => e.kind === 'pacedSite').length, 1);
  assert.equal(events.filter(e => e.kind === 'pacedAction').length, 0);
  t.mock.timers.tick(4000);
  assert.equal(events.filter(e => e.kind === 'released').length, 0);
});
