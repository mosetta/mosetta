import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerdLoader } from '../src/loader.mjs';

const native = process.env.MOSETTA_WORKERD_BINARY || process.env.MOSETTA_WORKERD_SHA256 ? test : test.skip;

native('a one-shot stream still occupies the site but cannot hide an idle named worker on another process', async t => {
  const loader = new WorkerdLoader({
    processes: 2, maxActive: 3, maxWarm: 1, perSite: 4, maxSubrequests: 1,
    policy: () => ({ warmOverlap: true }),
  });
  loader.setPublicFetch(request => new Response(new URL(request.url).pathname));
  t.after(() => loader.dispose());
  const worker = loader.get('same', () => ({
    mainModule: 'worker.js',
    modules: { 'worker.js': `
      let id;
      export default { async fetch(request) {
        id ??= crypto.randomUUID();
        return Response.json({id, path: await (await fetch(request.url)).text()});
      } };
    ` },
  })).getEntrypoint();
  async function open(tag, admission) {
    const request = new Request('https://example.invalid/' + tag);
    const response = await worker.fetch(request);
    assert.equal(loader.takeAdmission(request), admission, tag);
    return response;
  }
  // The two primary responses and their respective one-shot overflows stay unread.
  const first = await open('first');
  const second = await open('second');
  const left = await open('left', 'overlap-fresh');
  const right = await open('right', 'overlap-fresh');
  assert.equal((await open('full', 'site-busy')).status, 503);
  const { id } = await second.json();
  await left.json();
  assert.deepEqual(loader.snapshot().workers.map(slot => slot.active), [1, 1]);
  const next = await open('next');
  assert.deepEqual(await next.json(), { id, path: '/next' });
  assert.equal((await first.json()).path, '/first');
  assert.equal((await right.json()).path, '/right');
  assert.equal(loader.snapshot().active, 0);
  assert.equal(loader.activeCapabilityCount, 0);
});
