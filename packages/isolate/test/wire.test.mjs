import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode } from '../src/wire.mjs';

test('transport preserves binary data, missing values and literal tagged objects', () => {
  const data = {
    bytes: new Uint8Array([0, 255]),
    other: new ArrayBuffer(7),
    missing: undefined,
    number: 8n,
    plain: ['i', '7'],
  };
  assert.deepEqual(decode(JSON.parse(JSON.stringify(encode(data)))), data);
  assert.throws(() => encode({ fetch() {} }));
});

test('rejects lossy values and cycles, accepts repeated references by value', () => {
  const x = { ok: true };
  assert.deepEqual(decode(encode([x, x])), [x, x]);
  x.self = x;
  for (const value of [x, NaN, Infinity, new Date(), new Array(4), { [Symbol('x')]: true }]) {
    assert.throws(() => encode(value), TypeError);
  }
});
