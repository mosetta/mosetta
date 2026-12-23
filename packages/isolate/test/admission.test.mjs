import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { test } from 'node:test';
import { Loader } from '../src/loader-base.mjs';
import { WorkerdLoader } from '../src/loader.mjs';

test('capacity responses remain identical while per-request decisions distinguish the failing guard', async () => {
  const loader = new Loader({ perSite: 1, threshold: 1 });
  const now = Date.now();
  for (const [name, reason] of [['sys:bundle', 'system-busy'], ['prj:site:line', 'site-busy']]) {
    const request = new Request('https://test.invalid/');
    loader.calls.add({ site: name });
    const response = loader.checkCapacity(name, now, request, name);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), 'Worker capacity unavailable');
    assert.equal(response.headers.get('retry-after'), '1');
    assert.equal(loader.takeAdmission(request.clone()), undefined);
    assert.equal(loader.takeAdmission(request), reason);
    assert.equal(loader.takeAdmission(request), undefined);
  }
  const request = new Request('https://test.invalid/');
  loader.record('acme', 'timeout');
  assert.equal(loader.checkCapacity('acme', now, request, 'prj:acme:line').status, 503);
  assert.equal(loader.takeAdmission(request), 'cooldown');
  assert.equal(loader.checkCapacity('acme', now + 61000, request, 'prj:acme:line'), undefined);
  assert.equal(loader.stats.rejected, 3);
});

test('idle replacements report why the old process left without exposing its keys', {
  skip: !process.env.MOSETTA_WORKERD_BINARY && !process.env.MOSETTA_WORKERD_SHA256,
}, async t => {
  const loader = new WorkerdLoader({
    processes: 1, maxWarm: 1, maxRequestsPerProcess: 2,
    policy: (_, name) => name === 'private' ? { group: 'private' } : {},
  });
  const bus = channel('mosetta.isolate.rotation');
  const events = [];
  const take = event => events.push(event);
  bus.subscribe(take);
  t.after(async () => { bus.unsubscribe(take); await loader.dispose(); });
  async function run(name) {
    const stub = loader.get(name, () => ({
      mainModule: 'worker.js',
      modules: { 'worker.js': "export default { fetch: () => new Response('ok') }" },
    }));
    const reply = await stub.getEntrypoint().fetch(new Request('https://test.invalid/'));
    assert.equal(await reply.text(), 'ok');
  }
  await run('a');
  await run('b');
  await run('b');
  await run('b');
  await run('private');
  await loader.slots[0].runtime.close();
  await run('private');
  const base = { active: 0, admitted: 1, maxRequests: 2, warm: 1, retired: 0, sameProfile: true };
  assert.deepEqual(events, [
    { ...base, kind: 'capacity' },
    { ...base, kind: 'quota', admitted: 2 },
    { ...base, kind: 'group', sameProfile: false },
    { ...base, kind: 'dead' },
  ]);
  assert.equal(loader.snapshot().rotations, events.length);
});
