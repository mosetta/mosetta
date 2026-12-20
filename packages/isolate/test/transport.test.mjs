import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IsolatePool } from '@mosetta/isolate';

const binary = process.env.MOSETTA_WORKERD_BINARY;
const sha256 = process.env.MOSETTA_WORKERD_SHA256;
const native = binary || sha256 ? test : test.skip;
const source = `
export async function echo(value) { return value; }
export function windowOf(bytes) {
  return [bytes.byteOffset, bytes.buffer.byteLength, bytes.subarray(1, 3)];
}
export function mutate(a, b) { a[0] = 9; return b; }
let held;
export function save(bytes) { held = bytes; return [held, held, held.buffer]; }
export function change(n) { held[0] = n; return held; }

let count = 0;
export function calls() { return count; }
export function step() { return ++count; }
export function large(size) { return new Uint8Array(size).fill(++count).buffer; }
export function fail() { ++count; throw Error('operation rejected'); }
export function invalid() { ++count; return [new Uint8Array(8), () => {}]; }
`;

native('public RPC transport', async (t) => {
  const pool = new IsolatePool({
    binary,
    sha256,
    processes: 1,
    cpuMs: 3000,
    debug: process.env.WORKERD_TEST_DEBUG === '1',
  });
  t.after(() => pool.dispose());
  const worker = await pool.create({ source });

  await t.test('mixed batches preserve literal data, Unicode and exact binary ranges', async () => {
    const view = Uint8Array.of(71, 0, 255, 128, 1, 72).subarray(1, 5);
    const item = {
      ['__proto__']: { constructor: ['u'], toString: ['i', '123'] },
      '雪\0🦉': ['ё', 'ё', '"\\\n', undefined, null, false, 1.25, -(2n ** 99n)],
      nested: [{ view, data: view.buffer.slice(2, 4) }, view.subarray(2, 2), new ArrayBuffer(0)],
      tags: [
        ['v', 'AQ=='],
        ['b', 0],
        ['a', []],
        ['o', [['a', 1]]],
      ],
    };
    assert.deepEqual(await worker.call('echo', item), item);
    for (const length of [480, 512, 2048]) {
      const text = '界'.repeat(length);
      assert.equal(await worker.call('echo', text), text);
    }
    const result = await worker.batch([
      ['echo', 'начало'],
      ['echo', item],
      ['windowOf', view],
      ['echo', undefined],
      ['echo', view.buffer],
      ['echo', 0n],
    ]);
    assert.deepEqual(result, ['начало', item, [0, 4, Uint8Array.of(255, 128)], undefined, view.buffer, 0n]);
    assert.equal(result[2][2].buffer.byteLength, 2);
  });

  await t.test('calls capture their inputs before yielding and copy repeated arguments', async () => {
    const view = new Uint8Array(65537).fill(1);
    const first = worker.call('echo', { view, data: view.buffer });
    view.fill(2);
    const second = worker.call('mutate', view, view);
    view.fill(3);
    const [saved, other] = await Promise.all([first, second]);
    const ones = new Uint8Array(view.length).fill(1);
    assert.deepEqual(saved, { view: ones, data: ones.buffer });
    assert.deepEqual(other, new Uint8Array(view.length).fill(2));
    assert.equal(view[0], 3);
    saved.view[0] = 0;
    assert.equal(new Uint8Array(saved.data)[0], 1);
  });

  await t.test('each batch result captures guest state independently before the next mutation', async () => {
    const bytes = Uint8Array.of(1, 2);
    const [saved, middle, last] = await worker.batch([
      ['save', bytes],
      ['change', 3],
      ['change', 4],
    ]);
    assert.deepEqual(saved, [bytes, bytes, bytes.buffer]);
    assert.deepEqual(middle, Uint8Array.of(3, 2));
    assert.deepEqual(last, Uint8Array.of(4, 2));
    saved[0][1] = 99;
    assert.deepEqual(saved[1], bytes);
    assert.deepEqual(saved[2], bytes.buffer);
    assert.equal(middle[1], 2);
    assert.equal(last[1], 2);
  });

  await t.test('the 1 MiB budget applies to each direction and the entire batch', async () => {
    const before = await worker.call('calls');
    // Keep the original binary allowance, including the cost of the surrounding values.
    const view = new Uint8Array(768 * 1024).fill(167);
    const near = view.subarray(64);
    assert.deepEqual(await worker.call('echo', near), near);
    await assert.rejects(worker.call('step', view), /1 MiB/);
    const half = view.buffer.slice(0, view.length / 2);
    await assert.rejects(
      worker.batch([
        ['step', { half }],
        ['step', half],
      ]),
      /1 MiB/
    );
    assert.equal(await worker.call('calls'), before);
    await assert.rejects(worker.batch([['large', half.byteLength], ['large', half.byteLength], ['step']]), /1 MiB/);
    assert.equal(await worker.call('calls'), before + 2);
  });

  await t.test('binary arguments and results never cause retries after a failure', async () => {
    const bytes = new Uint8Array(16385);
    let expected = await worker.call('calls');
    await assert.rejects(
      worker.batch([
        ['step', bytes],
        ['echo', { bytes, bad: new Map() }],
      ]),
      /Unsupported value/
    );
    assert.equal(await worker.call('calls'), expected);
    const failures = [
      ['fail', /index 1.*operation rejected/],
      ['invalid', /index 1.*Unsupported value/],
    ];
    for (const [fn, error] of failures) {
      await assert.rejects(worker.batch([['large', bytes.length], [fn, bytes], ['step']]), error);
      expected += 2;
      assert.equal(await worker.call('calls'), expected);
    }
    assert.equal(await worker.call('step'), expected + 1);
  });
});

native('host capabilities preserve binary arguments, binary results and streamed HTTP replies', async (t) => {
  const { WorkerdLoader } = await import('@mosetta/isolate/loader');
  const pool = new WorkerdLoader({
    binary,
    sha256,
    processes: 1,
    bindingType: (key) => ({ storage: 'Store', service: 'Outbound' }[key]),
  });
  t.after(() => pool.dispose());
  const worker = pool.get('binary-services', () => ({
    compatibilityDate: '2026-09-01',
    mainModule: 'worker.js',
    modules: {
      'worker.js': `export default { async fetch(req, env, ctx) {
        const { storage, service, seed } = ctx.props.bindings;
        const result = await storage.put('sample', seed, { binary: seed.buffer, tag: 9n });
        if (result.tag !== 10n || result.data[0] !== 121) throw Error('Invalid metadata');
        return service.fetch(new Request('https://service.invalid/', { method: 'POST', body: result.data }));
      }}`,
    },
  }));
  const seed = new Uint8Array(131072).fill(42);
  let writes = 0;
  const bindings = {
    seed,
    storage: {
      put(key, bytes, options) {
        assert.equal(key, 'sample');
        assert.equal(options.tag, 9n);
        assert.deepEqual(bytes, seed);
        assert.deepEqual(options.binary, seed.buffer);
        bytes[0] = 121;
        writes++;
        return { data: bytes, tag: 10n };
      },
    },
    service: {
      fetch(req) {
        return new Response(req.body, { status: 201, headers: { 'x-mosetta-runner-outcome': 'data' } });
      },
    },
  };
  const entry = worker.getEntrypoint(undefined, { props: { bindings } });
  const result = await entry.fetch(new Request('https://test.invalid/'));
  assert.equal(result.status, 201);
  const bytes = new Uint8Array(await result.arrayBuffer());
  assert.equal(bytes[0], 121);
  assert.deepEqual(bytes.subarray(1), seed.subarray(1));
  assert.equal(seed[0], 42);
  assert.equal(writes, 1);
  assert.equal(pool.snapshot().grants, 0);
});
