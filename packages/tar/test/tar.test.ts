import { describe, expect, it } from 'vitest';
import { gunzip, gzip, parseTar, writeTar } from '../src/tar.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function rawHeaderWithSize(name: string, sizeField: string, validChecksum = true): Uint8Array {
  const block = new Uint8Array(512);
  const put = (text: string, offset: number) => block.set(encoder.encode(text), offset);
  put(name, 0);
  put('0000644\0', 100);
  put('0000000\0', 108);
  put('0000000\0', 116);
  put(sizeField, 124);
  put('00000000000\0', 136);
  put('        ', 148);
  put('0', 156);
  put('ustar\0' + '00', 257);
  if (validChecksum) {
    let sum = 0;
    for (const byte of block) sum += byte;
    put(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  } else {
    put('000000\0 ', 148);
  }
  return block;
}

describe('@mosetta/tar safety and archive bounds', () => {
  it('round-trips regular files and long ustar names cleanly', async () => {
    const longPath = `${'nested-dir/'.repeat(12)}entry.txt`;
    const tar = writeTar([
      { name: 'hello.txt', data: encoder.encode('world') },
      { name: longPath, data: encoder.encode('long-content') },
    ]);
    const gz = await gzip(tar);
    const entries = parseTar(await gunzip(gz));
    expect(entries.map((e) => [e.name, decoder.decode(e.data)])).toEqual([
      ['hello.txt', 'world'],
      [longPath, 'long-content'],
    ]);
  });

  it('rejects negative octal sizes immediately without infinite loop or OOM', () => {
    const evil = rawHeaderWithSize('evil.txt', '-1000\0', true);
    expect(() => parseTar(evil)).toThrow(/malformed octal/i);
  });

  it('rejects non-octal garbage sizes and checksum mismatches instead of silently truncating', () => {
    expect(() => parseTar(rawHeaderWithSize('bad.txt', 'not-octal\0', true))).toThrow(/malformed octal/i);
    expect(() => parseTar(rawHeaderWithSize('bad8.txt', '00000000088\0', true))).toThrow(/malformed octal/i);
    expect(() => parseTar(rawHeaderWithSize('badsum.txt', '00000000000\0', false))).toThrow(/checksum mismatch/i);
  });

  it('rejects entries whose declared size exceeds the archive buffer', () => {
    const truncated = rawHeaderWithSize('trunc.txt', '00000010000\0', true);
    expect(() => parseTar(truncated)).toThrow(/exceeds archive bounds/i);
  });

  it('enforces maxEntries and maxTotalBytes limits in parseTar', () => {
    const tar = writeTar([
      { name: 'a.txt', data: encoder.encode('12345') },
      { name: 'b.txt', data: encoder.encode('67890') },
      { name: 'c.txt', data: encoder.encode('abcde') },
    ]);
    expect(parseTar(tar, { maxEntries: 3, maxTotalBytes: 15 })).toHaveLength(3);
    expect(() => parseTar(tar, { maxEntries: 2 })).toThrow(/maximum entry count/i);
    expect(() => parseTar(tar, { maxTotalBytes: 10 })).toThrow(/maximum size/i);
  });

  it('aborts streaming gunzip when decompressed output exceeds maxBytes (gzip bomb protection)', async () => {
    const tenMiB = new Uint8Array(10 * 1024 * 1024);
    const bomb = await gzip(tenMiB);
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    await expect(gunzip(bomb, { maxBytes: 1024 * 1024 })).rejects.toThrow(/exceeds maximum size/i);
  });
});
