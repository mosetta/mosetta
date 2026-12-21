import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsolatePool } from '../src/pool.mjs';

import { eachEngine } from './engines.mjs';

const source = `
let n = 0;
export function calculate(a, b) { return a + b; }
export async function echo(value) { return value; }
export function next() { return ++n; }
export function fail() { throw Error('rejected operation'); }
export function badReturn() { return () => {}; }
export function large() { return 'abc'.repeat(360000); }
export async function outbound() {
  try { await globalThis.fetch('https://network.invalid/'); return 'allowed'; }
  catch (e) { return e.message.includes('not permitted') ? 'denied' : 'other'; }
}
export async function fetch(req, env, ctx) {
  if (new URL(req.url).pathname === '/rights') return Response.json([Object.keys(env), Object.keys(ctx.props.bindings)]);
  if (new URL(req.url).pathname === '/count') return new Response(String(n));
  if (new URL(req.url).pathname === '/stream') {
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('first'));
        await new Promise(resolve => setTimeout(resolve, 600));
        controller.enqueue(new TextEncoder().encode('last'));
        controller.close();
      }
    }), { headers: { 'content-type': 'text/event-stream' } });
  }
  return new Response(req.body, { status: 201, headers: { 'x-method': req.method } });
}
`;
const req = (path, init) => new Request('https://isolate.invalid/' + path, init);

async function withPool(options, fn) {
  const pool = new IsolatePool({ ...options, processes: 1, debug: process.env.WORKERD_TEST_DEBUG === '1' });
  try {
    await fn(pool);
  } finally {
    await pool.dispose();
    assert.equal(pool.snapshot().active, 0);
    assert.deepEqual(pool.snapshot().workers, []);
  }
}

test('invalid inputs and disposed handles are rejected without starting workerd', async () => {
  const settings = { binary: 'missing', sha256: '0'.repeat(64) };
  assert.throws(() => new IsolatePool({ ...settings, cpuMs: 0 }), RangeError);
  const pool = new IsolatePool(settings);
  await assert.rejects(pool.create({ source: '' }), /module source/);
  await assert.rejects(pool.create({ source, name: 7 }), /name/);
  await assert.rejects(pool.create({ source, limits: { memoryMb: 0 } }), RangeError);
  await assert.rejects(pool.create({ source, fresh: 'true' }), /fresh/);
  assert.equal(pool.snapshot().starts, 0);
  await pool.dispose();
  await pool[Symbol.asyncDispose]();
  await assert.rejects(pool.create({ source }), /disposed/);
});

eachEngine('probe rejects invalid modules; fresh and named handles have independent state', options =>
  withPool(options, async (pool) => {
    await pool.ready();
    await assert.rejects(pool.create({ source: 'export const nope = ;' }), options.engine === 'node' ? /Unexpected token/ : /502/);
    assert.equal(pool.snapshot().warm, 0);
    const a = await pool.create({ source, name: 'same' });
    const b = await pool.create({ source, name: 'same' });
    const fresh = await pool.create({ source, fresh: true });
    assert.equal(await a.call('next'), 1);
    assert.equal(await a.call('next'), 2);
    assert.equal(await b.call('next'), 1);
    assert.deepEqual(await fresh.batch([['next'], ['next']]), [1, 2]);
    assert.equal(await fresh.call('next'), 1);
    assert.equal(pool.snapshot().warm, 2);
    await a.dispose();
    await a[Symbol.asyncDispose]();
    assert.equal(pool.snapshot().warm, 1);
    await assert.rejects(a.call('next'), /disposed/);
    await assert.rejects(a.fetch(req('')), /disposed/);
    assert.equal(await b.call('next'), 2);
    await pool.dispose();
    await assert.rejects(b.call('next'), /disposed/);
  })
);

eachEngine('RPC preserves tagged data and call order; errors stop the batch without replay', options =>
  withPool(options, async (pool) => {
    const worker = await pool.create({ source });
    assert.equal(await worker.call('calculate', 1, 2), 3);
    assert.equal(await worker.call('outbound'), 'denied');
    const bytes = new Uint8Array([99, 0, 255, 88]).subarray(1, 3);
    const item = { a: 10n, b: undefined, c: null, d: bytes, e: bytes.slice().buffer, f: ['i', '2'] };
    assert.deepEqual(await worker.batch([['echo', item], ['next'], ['echo', undefined], ['next']]), [
      item,
      1,
      undefined,
      2,
    ]);
    assert.deepEqual(await worker.batch([]), []);
    await assert.rejects(worker.batch([['next'], ['fail'], ['next']]), /index 1.*rejected operation/);
    assert.equal(await worker.call('next'), 4);
    await assert.rejects(worker.call('constructor'), /Unknown function export/);
    await assert.rejects(worker.call('badReturn'), /Unsupported value/);
    await assert.rejects(
      worker.call('echo', () => {}),
      /Unsupported value/
    );
    await assert.rejects(worker.batch([['next'], []]), /functionName/);
    await assert.rejects(worker.batch(Array(1025).fill(['next'])), /1024/);
    await assert.rejects(worker.call('echo', 'ы'.repeat(530000)), /1 MiB/);
    await assert.rejects(worker.batch([['large'], ['next']]), /1 MiB/);
    assert.equal(await worker.call('next'), 5);
    assert.equal(pool.snapshot().active, 0);
  })
);

eachEngine('an HTTP POST cannot impersonate an RPC; streams release on cancellation and disposal', options =>
  withPool(options, async (pool) => {
    const worker = await pool.create({ source });
    const body = JSON.stringify([['a', ['next']]]);
    const r = await worker.fetch(req('', { method: 'POST', headers: { 'x-operation': 'batch' }, body }));
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('x-method'), 'POST');
    assert.equal(await r.text(), body);
    assert.equal(await (await worker.fetch(req('count'))).text(), '0');
    const audit = await worker.fetch(req('rights', { headers: { 'x-mosetta-runner-outcome': 'cpu' } }));
    assert.deepEqual(await audit.json(), [[], []]);
    assert.equal(pool.snapshot().cpu, 0);
    const bytes = new Uint8Array(1024 * 1024 + 1).fill(42);
    const echo = await worker.fetch(req('bytes', { method: 'PUT', body: bytes }));
    assert.deepEqual(new Uint8Array(await echo.arrayBuffer()), bytes);
    const stream = await worker.fetch(req('stream'));
    const reader = stream.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
    assert.equal(pool.snapshot().active, 1);
    await reader.cancel();
    assert.equal(pool.snapshot().active, 0);
    const ctrl = new AbortController();
    const pending = (await worker.fetch(req('stream', { signal: ctrl.signal }))).body.getReader();
    await pending.read();
    globalThis.gc?.(); // The response must retain the full chain of abort signals.
    ctrl.abort();
    await assert.rejects(pending.read(), { name: 'AbortError' });
    const open = (await worker.fetch(req('stream'))).body.getReader();
    await open.read();
    await worker.dispose();
    await assert.rejects(open.read(), { name: 'AbortError' });
    assert.equal(pool.snapshot().active, 0);
  })
);

eachEngine('per-handle budgets and default.fetch work, including a request deadline', options =>
  withPool(options, async (pool) => {
    await pool.ready();
    const worker = await pool.create({
      source: `export default { fetch: () => new Response('default') };
             export async function delay(){ await new Promise(r=>setTimeout(r,3200)); }`,
      limits: { cpuMs: 300, memoryMb: 48, startupCpuMs: 1200, timeoutMs: 1500 },
    });
    assert.equal(await (await worker.fetch(req(''))).text(), 'default');
    const slot = pool.snapshot().workers[0];
    assert.equal(slot.cpuMs, 300);
    assert.equal(slot.memoryMb, 48);
    assert.equal(slot.startupCpuMs, 1200);
    await assert.rejects(worker.call('delay'), /546.*deadline/);
    assert.equal(pool.snapshot().timeout, 1);
  })
);

eachEngine('per-handle CPU cutoff leaves another warm module available', options =>
  withPool(options, async (pool) => {
    const limits = { cpuMs: 40 };
    const sibling = await pool.create({ source, name: 'sibling', limits });
    assert.equal(await sibling.call('next'), 1);
    const busy = await pool.create({
      source: `export function compute() {
      let x = 1;
      for (let i = 0; i < 192000000; i++) x = (Math.imul(x, 1664525) + 1013904223) | 0;
      return x;
    }`,
      name: 'bounded-cpu-probe',
      limits,
    });
    const pid = pool.snapshot().workers[0].pid;
    await assert.rejects(busy.call('compute'), /546.*cpu/i);
    assert.equal(await sibling.call('next'), 2);
    assert.equal(pool.snapshot().cpu, 1);
    assert.equal(pool.snapshot().workers[0].pid, pid);
  })
);
