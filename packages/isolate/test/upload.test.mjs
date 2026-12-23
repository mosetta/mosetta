import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { upload } from '../src/process.mjs';
import { WorkerdLoader } from '../src/loader.mjs';

function socket() {
  const send = new EventEmitter();
  send.chunks = [];
  send.write = value => {
    send.chunks.push(value);
    return false;
  };
  send.end = () => { send.ended = true; };
  send.destroy = () => { send.destroyed = true; send.emit('close'); };
  return send;
}

test('a full socket pauses production until drain and closes once after EOF', async () => {
  const send = socket();
  let read = 0;
  const body = new ReadableStream({
    pull(c) {
      if (++read === 3) c.close();
      else c.enqueue(Uint8Array.of(read));
    },
  }, { highWaterMark: 0 });
  const done = upload(body, send);
  for (let n = 1; n <= 2; n++) {
    await tick();
    assert.equal(read, n);
    assert.equal(send.chunks.length, n);
    assert.equal(send.ended, undefined);
    send.emit('drain');
  }
  await done;
  assert.equal(send.ended, true);
  assert.equal(body.locked, false);
  assert.deepEqual(send.eventNames(), []);
});

for (const state of ['closed', 'reading', 'writing']) {
  test('disconnect cancels a producer when ' + state, { timeout: 3000 }, async () => {
    const send = socket();
    let cancelled = 0;
    const body = new ReadableStream({
      pull(c) {
        if (state === 'writing') c.enqueue(Uint8Array.of(255));
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    if (state === 'closed') send.destroy();
    const done = upload(body, send);
    await tick();
    if (state !== 'closed') send.destroy();
    await done;
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
    assert.equal(send.ended, undefined);
    assert.deepEqual(send.eventNames(), []);
  });
}

test('upload propagates a producer error without ending or replaying the request', async () => {
  const send = socket();
  const body = new ReadableStream({ pull() { throw Error('source failed'); } });
  await assert.rejects(upload(body, send), /source failed/);
  assert.equal(body.locked, false);
  assert.deepEqual(send.chunks, []);
  assert.equal(send.ended, undefined);
  assert.deepEqual(send.eventNames(), []);
});

const binary = process.env.MOSETTA_WORKERD_BINARY;
const sha256 = process.env.MOSETTA_WORKERD_SHA256;
test('private socket preserves bytes on both sides of the inline metadata limit', { skip: !binary && !sha256 }, async t => {
  const pool = new WorkerdLoader({ binary, sha256, processes: 1 });
  t.after(() => pool.dispose());
  const worker = pool.get('socket', () => ({
    compatibilityDate: '2026-09-01', mainModule: 'worker.js', globalOutbound: null,
    modules: { 'worker.js': `export default {async fetch(req,env,ctx) {
      const match = req.headers.get('x-note') === ctx.props.bindings.note;
      if (!match || req.headers.has('x-mosetta-runner-meta')) return new Response(null,{status:400});
      return new Response(req.body);
    }}` },
  }));
  const bus = channel('mosetta.isolate.transport');
  const seen = [];
  const record = event => seen.push(event);
  bus.subscribe(record);
  t.after(() => bus.unsubscribe(record));
  for (const [size, kind] of [[3900, 'inline'], [5200, 'separate']]) {
    const note = 'x'.repeat(size);
    const given = Uint8Array.from({ length: 131071 }, (_, i) => i % 256);
    const req = new Request('https://private.test/', {
      method: 'POST', headers: { 'x-note': note, 'x-mosetta-runner-meta': 'spoof', 'content-length': '1' },
      body: given,
    });
    const res = await worker.getEntrypoint(undefined, { props: { bindings: { note } } }).fetch(req);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), given);
    assert.equal(req.bodyUsed, true);
    assert.deepEqual(seen.map(x => x.kind), ['prepare', kind]);
    for (const event of seen) {
      assert.deepEqual(Object.keys(event).sort(), ['kind', 'ms']);
      assert(event.ms >= 0);
    }
    seen.length = 0;
  }
  assert.equal(pool.snapshot().active, 0);
  assert.equal(pool.activeCapabilityCount, 0);
});

test('aborting a pending upload cancels the source and releases the slot', { skip: !binary && !sha256, timeout: 12000 }, async t => {
  const pool = new WorkerdLoader({ binary, sha256, processes: 1, timeoutMs: 8000 });
  t.after(() => pool.dispose());
  const worker = pool.get('pending', () => ({
    compatibilityDate: '2026-09-01', mainModule: 'worker.js', globalOutbound: null,
    modules: { 'worker.js': 'export default {async fetch(req){return new Response(await req.text())}}' },
  }));
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const body = new ReadableStream({
    pull() { started.resolve(); },
    cancel() { stopped.resolve(); },
  }, { highWaterMark: 0 });
  const controller = new AbortController();
  const req = new Request('https://upload.test/', { method: 'POST', signal: controller.signal, duplex: 'half', body });
  const response = worker.getEntrypoint().fetch(req);
  await started.promise;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await stopped.promise;
  await tick();
  assert.equal(body.locked, false);
  assert.equal(pool.snapshot().active, 0);
  assert.equal(pool.activeCapabilityCount, 0);
  const again = await worker.getEntrypoint().fetch(new Request('https://upload.test/', { method: 'POST', body: 'ok' }));
  assert.equal(await again.text(), 'ok');
});
