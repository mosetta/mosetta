import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerdLoader } from '../src/loader.mjs';
import { stream } from '../src/response.mjs';

const native = process.env.MOSETTA_WORKERD_BINARY || process.env.MOSETTA_WORKERD_SHA256 ? test : test.skip;
const key = 'sys:release:v1';
const source = {
  mainModule: 'worker.js',
  modules: { 'worker.js': `
    let id, previous;
    export default { async fetch(req, env, ctx) {
      id ??= crypto.randomUUID();
      const binding = ctx.props.bindings.READ;
      let prior = null;
      if (previous) {
        try { prior = await previous.get(); }
        catch { prior = 'revoked'; }
      }
      previous = binding;
      const value = await binding.get();
      if (value === 'fail') throw Error('guest failure');
      const attempt = async () => {
        try { return await (await fetch(req.url)).text(); }
        catch { return 'denied'; }
      };
      return Response.json({ id, prior, value, calls: [await attempt(), await attempt()] });
    } }
  ` },
};

function setup(t, options = {}) {
  const pool = new WorkerdLoader({
    processes: 1, maxSubrequests: 1, policy: () => ({ warmOverlap: true }),
    bindingMethods: name => name === 'READ' ? ['get'] : null,
    ...options,
  });
  pool.setPublicFetch(req => new Response(new URL(req.url).pathname));
  t.after(async () => {
    await pool.dispose();
    assert.equal(pool.snapshot().active, 0);
    assert.equal(pool.activeCapabilityCount, 0);
  });
  async function send(value, expected, { signal, name = key, factory = () => source } = {}) {
    const req = new Request('https://test.invalid/' + value, { signal });
    const props = { bindings: { READ: { get: () => value } } };
    const response = await pool.get(name, factory).getEntrypoint(undefined, { props }).fetch(req);
    assert.equal(pool.takeAdmission(req), expected);
    assert.equal(pool.takeAdmission(req), undefined);
    return response;
  }
  return { pool, send };
}

native('a single spare resets its outbound quota and revokes request grants at EOF', async t => {
  const { pool, send } = setup(t, { maxWarm: 2, maxActive: 3 });
  // Keep response bodies unread to hold slots without depending on wall-clock timing.
  const primary = await send('a');
  const spare = await send('b', 'overlap-new');
  const extra = await send('c', 'overlap-fresh');
  assert.equal(pool.snapshot().active, 3);
  assert.equal(pool.snapshot().workers[0].keys, 2);
  assert.equal((await send('d', 'warm-busy')).status, 503);
  const b = await spare.json();
  const next = await (await send('e', 'overlap-reuse')).json();
  const a = await primary.json();
  const c = await extra.json();
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(next.id, b.id);
  assert.equal(next.prior, 'revoked');
  for (const [tag, result] of [['a', a], ['b', b], ['c', c], ['e', next]]) {
    assert.equal(result.value, tag);
    assert.deepEqual(result.calls, ['/' + tag, 'denied']);
  }
  assert.equal(pool.snapshot().active, 0);
  assert.equal(pool.activeCapabilityCount, 0);
  assert.equal(pool.warmIsolateCount, 2);
});

native('opt-in is per invocation, fresh calls stay fresh and a retired spare still consumes capacity', async t => {
  const policy = (_site, _name, req) => ({
    warmOverlap: !req.url.endsWith('/off'), fresh: req.url.endsWith('/fresh'),
  });
  const { pool, send } = setup(t, { policy, maxWarm: 2 });
  const primary = await send('a');
  const b = await (await send('b', 'overlap-new')).json();
  assert.notEqual((await (await send('off', 'overlap-fresh')).json()).id, b.id);
  assert.notEqual((await (await send('fresh')).json()).id, b.id);
  const canceled = await send('abandon', 'overlap-reuse');
  await canceled.body.cancel();
  assert.equal(pool.warmIsolateCount, 1);
  assert.notEqual((await (await send('next', 'overlap-fresh')).json()).id, b.id);
  assert.equal((await send('other', 'pool-busy', { name: 'different' })).status, 503);
  await primary.text();
  await (await send('other', undefined, { name: 'different' })).text();
  assert.equal(pool.snapshot().rotations, 1);
  assert.equal(pool.activeCapabilityCount, 0);
});

native('abort, dispatch failure and forgetting a key discard its spare and static authority', async t => {
  const { pool, send } = setup(t);
  const primary = await send('a');
  const controller = new AbortController();
  const interrupted = await send('b', 'overlap-new', { signal: controller.signal });
  controller.abort();
  await assert.rejects(interrupted.text(), { name: 'AbortError' });
  assert.equal(pool.warmIsolateCount, 1);
  const failed = await send('fail', 'overlap-new');
  assert.equal(failed.status, 502);
  await failed.text();
  assert.equal(pool.warmIsolateCount, 1);
  const previous = await send('old', 'overlap-new');
  pool.forget(key);
  assert.equal(pool.warmIsolateCount, 0);
  const factory = () => ({ ...source, globalOutbound: { fetch: () => new Response('replacement') } });
  const current = await send('current', undefined, { factory });
  const copy = await (await send('copy', 'overlap-new', { factory })).json();
  await previous.body.cancel();
  assert.equal(pool.warmIsolateCount, 2);
  const again = await (await send('again', 'overlap-reuse', { factory })).json();
  assert.equal(again.id, copy.id);
  for (const result of [await current.json(), copy, again]) assert.deepEqual(result.calls, ['replacement', 'denied']);
  assert.deepEqual((await primary.json()).calls, ['/a', 'denied']);
  assert.equal(pool.activeCapabilityCount, 0);
});

native('a forgotten pending factory cannot seed the replacement spare', async t => {
  const { pool, send } = setup(t);
  const delayed = Promise.withResolvers();
  const factory = () => delayed.promise;
  const first = send('old-a', undefined, { factory });
  const second = send('old-b', 'overlap-fresh', { factory });
  pool.forget(key);
  const main = await send('main');
  const spare = await (await send('spare', 'overlap-new')).json();
  delayed.resolve({ ...source, globalOutbound: { fetch: () => new Response('old') } });
  for (const response of await Promise.all([first, second])) {
    const result = await response.json();
    assert.deepEqual(result.calls, ['old', 'denied']);
    assert.notEqual(result.id, spare.id);
  }
  const current = await (await send('new', 'overlap-reuse')).json();
  assert.equal(current.id, spare.id);
  assert.deepEqual(current.calls, ['/new', 'denied']);
  await main.text();
});

native('incompatible worker profiles never share or multiply the same key’s spare', async t => {
  const policy = (_site, _name, req) => ({ warmOverlap: true, group: req.url.endsWith('/other') ? 'other' : 'main' });
  const { pool, send } = setup(t, { processes: 2, policy });
  const primary = await send('first');
  // Reserve the second process for its distinct budget profile before adding a spare.
  const other = await send('other');
  const spare = await (await send('second', 'overlap-new')).json();
  const temporary = await (await send('other', 'overlap-fresh')).json();
  assert.notEqual(temporary.id, spare.id);
  assert.equal(pool.warmIsolateCount, 3);
  assert.equal((await (await send('again', 'overlap-reuse')).json()).id, spare.id);
  await other.text();
  await primary.text();
});

native('a dead process cannot retain grants or replay an interrupted spare', async t => {
  const { pool, send } = setup(t);
  const main = await send('first');
  const prior = await (await send('spare', 'overlap-new')).json();
  const { runtime } = pool.slots[0];
  let attempts = 0;
  runtime.request = async () => {
    attempts++;
    // Stop only this test's process between admission and delivery.
    await runtime.close();
    throw Error('worker stopped');
  };
  const response = await send('interrupted', 'crash');
  assert.equal(response.status, 503);
  assert.equal(attempts, 1);
  await main.body.cancel();
  assert.equal(pool.snapshot().active, 0);
  assert.equal(pool.activeCapabilityCount, 0);
  const next = await send('next');
  const replacement = await (await send('replacement', 'overlap-new')).json();
  assert.notEqual(replacement.id, prior.id);
  assert.equal(replacement.prior, null);
  assert.equal(pool.snapshot().rotations, 1);
  await next.text();
});

test('a broken response reader reports interruption', async () => {
  const body = new ReadableStream({ start(controller) { controller.error(Error('lost')); } });
  const finished = [];
  const result = stream(body, new AbortController().signal, canceled => finished.push(canceled));
  await assert.rejects(result.getReader().read(), /lost/);
  assert.deepEqual(finished, [true]);
});

native('simultaneous bursts use both processes without creating uncached overlap copies', async t => {
  const { pool } = setup(t, { processes: 2, perSite: 8, maxActive: 16, maxWarm: 8 });
  const waves = [];
  for (let round = 0; round < 3; round++) {
    const calls = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const request = new Request('https://test.invalid/' + index);
      const props = { bindings: { READ: { get: () => String(index) } } };
      const reply = await pool.get(key, () => source).getEntrypoint(undefined, { props }).fetch(request);
      return { reply, decision: pool.takeAdmission(request) ?? 'primary' };
    }));
    const keys = pool.snapshot().workers.map(slot => slot.keys);
    const decisions = calls.map(call => call.decision);
    const values = await Promise.all(calls.map(call => call.reply.json()));
    assert.equal(new Set(values.map(item => item.id)).size, 8);
    values.forEach((item, index) => {
      assert.equal(item.value, String(index));
      assert.deepEqual(item.calls, ['/' + index, 'denied']);
      if (round) assert.equal(item.prior, 'revoked');
    });
    assert.equal(pool.snapshot().active, 0);
    assert.equal(pool.activeCapabilityCount, 0);
    waves.push({ keys, decisions });
  }
  for (const [round, { keys, decisions }] of waves.entries()) {
    assert.deepEqual(keys, [4, 4]);
    assert.equal(decisions.includes('overlap-fresh'), false);
    assert.equal(decisions.filter(d => d === (round ? 'overlap-reuse' : 'overlap-new')).length, 6);
  }
});

native('retire an interrupted metered primary without reusing its outbound ID', async t => {
  const { pool, send } = setup(t);
  const first = await (await send('first')).json();
  const dropped = await send('abandon');
  await dropped.body.cancel();
  assert.equal(pool.warmIsolateCount, 0);
  const second = await (await send('second')).json();
  assert.notEqual(second.id, first.id);
  assert.equal(second.prior, null);
  const current = await send('current');
  const spare = await (await send('spare', 'overlap-new')).json();
  await current.body.cancel();
  const promoted = await (await send('next')).json();
  assert.equal(promoted.id, spare.id);
  assert.equal(promoted.prior, 'revoked');
  assert.deepEqual(promoted.calls, ['/next', 'denied']);
  assert.equal(pool.slots[0].retired, 2);
});

native('a draining process keeps its stream, then rotates to serve concurrent calls', async t => {
  const { pool, send } = setup(t, { processes: 2, maxRequestsPerProcess: 3 });
  const old = await (await send('first')).json();
  await (await send('second')).json();
  const held = await send('third');
  const next = await send('new');
  const spare = await send('copy', 'overlap-new');
  assert.equal(pool.snapshot().rotations, 0);
  assert.equal((await held.json()).id, old.id);
  const replacement = await send('replacement');
  assert.equal(pool.snapshot().rotations, 1);
  const results = await Promise.all([next.json(), spare.json(), replacement.json()]);
  assert.deepEqual(results.map(x => x.value), ['new', 'copy', 'replacement']);
  assert.ok(results.every(x => x.id !== old.id));
});

native('leave room for a different project and balance sequentially warmed keys', async t => {
  const { pool, send } = setup(t, { processes: 2, maxWarm: 3, maxActive: 8 });
  const primary = await send('a');
  const other = await send('b');
  const spare = await send('c', 'overlap-new');
  const extra = await send('d', 'overlap-new');
  const uncached = await send('e', 'overlap-fresh');
  assert.deepEqual(pool.snapshot().workers.map(s => s.keys), [2, 2]);
  for (const name of ['project-a', 'project-b']) {
    const result = await (await send(name, undefined, { name })).json();
    assert.equal(result.value, name);
  }
  assert.deepEqual(pool.snapshot().workers.map(s => s.keys), [3, 3]);
  await Promise.all([primary, other, spare, extra, uncached].map(r => r.text()));
});

native('sequential cold project keys use both available CPUs and keep affinity', async t => {
  const { pool, send } = setup(t, { processes: 2, policy: () => ({}) });
  const first = await (await send('a', undefined, { name: 'project-a' })).json();
  await (await send('b', undefined, { name: 'project-b' })).json();
  assert.deepEqual(pool.snapshot().workers.map(s => s.keys), [1, 1]);
  assert.equal((await (await send('again', undefined, { name: 'project-a' })).json()).id, first.id);
});

native('a named worker outside the copy pool keeps state when its reader leaves', async t => {
  const { pool, send } = setup(t, { policy: () => ({}) });
  const first = await (await send('first')).json();
  const response = await send('abandon');
  await response.body.cancel();
  assert.equal(pool.activeCapabilityCount, 0);
  const next = await (await send('next')).json();
  assert.equal(next.id, first.id);
  assert.equal(next.prior, 'revoked');
  assert.deepEqual(next.calls, ['/next', 'denied']);
});

native('a full cache on a compatible process can serve a metered one-shot when the home process is full', async t => {
  const { pool, send } = setup(t, { processes: 2, maxWarm: 1, maxActive: 1, perSite: 2 });
  const resident = await (await send('resident', undefined, { name: 'other' })).json();
  const page = { name: 'prj:shop:page' };
  const first = await send('home', undefined, page);
  const extra = await send('overflow', 'overlap-fresh', page);
  assert.deepEqual(pool.snapshot().workers.map(s => [s.active, s.keys]), [[1, 1], [1, 1]]);
  assert.equal((await send('site', 'site-busy', page)).status, 503);
  assert.equal((await send('full', 'warm-busy', { name: 'other' })).status, 503);
  const value = await extra.json();
  assert.equal(value.value, 'overflow');
  assert.deepEqual(value.calls, ['/overflow', 'denied']);
  assert.equal(value.prior, null);
  const home = await first.json();
  assert.notEqual(value.id, home.id);
  assert.notEqual(value.id, resident.id);
  assert.equal((await (await send('again', undefined, page)).json()).id, home.id);
  assert.equal((await (await send('still', undefined, { name: 'other' })).json()).id, resident.id);
  assert.equal(pool.snapshot().rotations, 0);
  assert.equal(pool.activeCapabilityCount, 0);
});

native('overflow cannot move stateful applications or cross resource groups', async t => {
  for (const grouped of [true, false]) {
    const { send } = setup(t, {
      processes: 2, maxWarm: 1, maxActive: 1,
      policy: (_site, name) => ({ warmOverlap: grouped, group: grouped ? name : 'shared' }),
    });
    await (await send('other', undefined, { name: 'other' })).text();
    const first = await send('one');
    assert.equal((await send('full', 'warm-busy')).status, 503);
    await first.text();
  }
});
