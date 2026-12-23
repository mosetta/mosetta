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

function limited(t, extra = {}) {
  const loader = new WorkerdLoader({
    perSite: 1, processes: 1, maxActive: 2, maxWarm: 2, maxSubrequests: 1, siteWaitMs: 120,
    siteOf: name => name.split('/')[0],
    policy: () => ({ warmOverlap: true }),
    ...extra,
  });
  t.after(() => loader.dispose());
  const factories = [];
  const open = (name, signal, path = name) => {
    const req = new Request('https://example.invalid/' + path, { signal });
    const stub = loader.get(name, () => {
      factories.push(name);
      return {
        mainModule: 'worker.js',
        modules: { 'worker.js': 'export default {fetch(r){return new Response(new URL(r.url).pathname)}}' },
      };
    }).getEntrypoint();
    return { req, response: stub.fetch(req) };
  };
  return { loader, open, factories };
}

native('released capacity wakes only the next eligible site request, without granting queued calls', async t => {
  const { loader, open, factories } = limited(t);
  const first = await open('a/source').response;
  // A cold compilation can exceed the queue timeout. Exercise the
  // handoff on an already loaded worker, with independent requests.
  const next = open('a/source', undefined, 'a/next');
  const last = open('a/source', undefined, 'a/last');
  assert.deepEqual(factories, ['a/source']);
  assert.equal(loader.snapshot().active, 1);
  assert.equal(await first.text(), '/a/source');
  assert.equal(await (await next.response).text(), '/a/next');
  assert.equal(await (await last.response).text(), '/a/last');
  assert.deepEqual(factories, ['a/source']);
  assert.equal(loader.snapshot().active, 0);
  assert.equal(loader.activeCapabilityCount, 0);
});

native('abort, overflow, expiry and shutdown release pending callers without executing their factories', async t => {
  const { loader, open, factories } = limited(t);
  const first = await open('a/source').response;
  const ac = new AbortController();
  const canceled = open('a/cancel', ac.signal);
  ac.abort();
  await assert.rejects(canceled.response, { name: 'AbortError' });
  const waiting = Array.from({ length: 4 }, (_, i) => open('a/wait' + i));
  const overflow = open('a/full');
  assert.equal((await overflow.response).status, 503);
  assert.equal(loader.takeAdmission(overflow.req), 'site-busy');
  for (const item of waiting) {
    assert.equal((await item.response).status, 503);
    assert.equal(loader.takeAdmission(item.req), 'site-busy');
  }
  assert.equal(loader.snapshot().active, 1);
  const closing = assert.rejects(open('a/closed').response, /disposed/);
  await loader.dispose();
  await closing;
  assert.deepEqual(factories, ['a/source']);
  assert.equal(loader.snapshot().active, 0);
  assert.equal(loader.activeCapabilityCount, 0);
  await first.text().catch(() => {});
});

native('ordinary and fresh calls reject immediately even when waiting is configured', async t => {
  const { open, factories } = limited(t, {
    policy: (_site, name) => ({ warmOverlap: name !== 'a/plain', fresh: name === 'a/fresh' }),
  });
  const first = await open('a/source').response;
  const plain = open('a/plain');
  const fresh = open('a/fresh');
  await first.text();
  assert.equal((await plain.response).status, 503);
  assert.equal((await fresh.response).status, 503);
  assert.deepEqual(factories, ['a/source']);
});
