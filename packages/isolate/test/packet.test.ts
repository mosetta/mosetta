import { describe, expect, it } from 'vitest';
import { collect } from '../src/rpc.mjs';
import { encode, pack, PacketLimitError, PacketWriter, unpack } from '../src/wire.mjs';

describe('isolate transport selection', () => {
  it('keeps ordinary JSON and small binary values on the text path', () => {
    const value = { names: ['ä', undefined, 7n, null, 2.5], bytes: Uint8Array.of(0, 255), empty: new ArrayBuffer(0) };
    const text = pack(value);
    expect(text).toBe(JSON.stringify(encode(value)));
    expect(unpack(Buffer.from(text))).toEqual(value);
    expect(() => pack(new Date())).toThrow('Unsupported');
    expect(() => pack(new Array(2))).toThrow('dense');
  });

  it('uses the exact prior budget across text, binary and multiple attachments', () => {
    for (const length of [0, 127, 4095, 4096, 4097, 65536]) {
      const storage = Buffer.alloc(length + 10, 128);
      const slice = storage.subarray(5, 5 + length);
      const value = { name: '🚦', slice, second: [slice, slice.buffer.slice(5, 5 + length)] };
      const limit = Buffer.byteLength(JSON.stringify(encode(value)));
      expect(() => pack(value, limit - 1)).toThrow(PacketLimitError);
      const encoded = pack(value, limit);
      const bytes = Buffer.from(encoded);
      expect(() => unpack(bytes, limit - 1)).toThrow(PacketLimitError);
      if (length >= 4096) expect(bytes.byteLength).toBeLessThan(limit);
      const result = unpack(bytes, limit);
      expect(result.slice.buffer.byteLength).toBe(length);
      expect(result.second[1].byteLength).toBe(length);
      expect(result.slice.buffer).not.toBe(result.second[0].buffer);
      expect(Buffer.from(result.slice).equals(slice)).toBe(true);
    }
  });

  it('takes a snapshot of every result, even if a later call mutates the same view', () => {
    const writer = new PacketWriter(65536);
    const data = new Uint8Array(8192).fill(5);
    writer.push(data);
    data[0] = 9;
    writer.push({ data });
    const [before, after] = unpack(writer.finish(), 65536, true);
    expect(before[0]).toBe(5);
    expect(after.data[0]).toBe(9);
  });

  it('rejects malformed, truncated and oversized packets without interpreting binary as text', () => {
    const data = pack(new Uint8Array(8192));
    const version = data.slice();
    version[1]++;
    const descriptor = data.slice();
    descriptor.fill(255, 2, 6);
    for (const bad of [data.slice(0, 4), version, descriptor, data.slice(0, -1), Buffer.concat([data, Buffer.of(0)])]) {
      expect(() => unpack(bad)).toThrow('RPC');
    }
    expect(() => unpack(Buffer.from('["v",65536]'))).toThrow('byte tag');
    expect(() => unpack(Buffer.from('null'), 10, true)).toThrow('list');
    expect(() => unpack(Buffer.from('["unknown"]'))).toThrow('wire type');
  });

  it('limits the bytes actually received, including multi-chunk replies', async () => {
    const one = Buffer.from('one');
    expect(await collect([one], 3, 'budget')).toBe(one);
    expect(await collect([one, one], 6, 'budget')).toEqual(Buffer.from('oneone'));
    await expect(collect([one, one], 5, 'budget')).rejects.toThrow('budget');
  });
});
