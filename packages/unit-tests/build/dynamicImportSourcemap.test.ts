import { describe, expect, it } from 'vitest';
import { rewriteDynamicImportsWithMap, shiftSourcemapColumns } from '../../build/src/plugins/dynamicImport.mjs';

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;

function decodeSegments(mappings: string): Array<Array<{ genCol: number; srcIdx: number; origLine: number; origCol: number }>> {
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  return mappings.split(';').map((line) => {
    if (!line) return [];
    let genCol = 0;
    return line.split(',').map((seg) => {
      const nums: number[] = [];
      let i = 0;
      while (i < seg.length) {
        let result = 0;
        let shift = 0;
        while (i < seg.length) {
          const d = VLQ_LOOKUP[seg.charCodeAt(i++)];
          result += (d & 31) << shift;
          shift += 5;
          if ((d & 32) === 0) break;
        }
        nums.push((result & 1) === 1 ? -(result >> 1) : (result >> 1));
      }
      genCol += nums[0] ?? 0;
      if (nums.length >= 4) {
        srcIdx += nums[1];
        origLine += nums[2];
        origCol += nums[3];
      }
      return { genCol, srcIdx, origLine, origCol };
    });
  });
}

function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (vlq > 0);
  return out;
}

describe('dynamicImport sourcemap column shifting', () => {
  it('shifts generated columns after one or multiple dynamic imports on the same line while preserving untouched lines', () => {
    const line0 = '/* banner */';
    const line1 = 'const a = import("x"); const b = import("y"); const c = boom();';
    const line2 = 'const d = 42;';
    const code = `${line0}\n${line1}\n${line2}`;

    // Build a synthetic v3 sourcemap mapping key tokens on line 1 and line 2
    const tokCols = [
      line1.indexOf('const a'),
      line1.indexOf('import("x")'),
      line1.indexOf('"x"'),
      line1.indexOf('import("y")'),
      line1.indexOf('boom()'),
    ];
    let prevCol = 0;
    const line1Segs = tokCols.map((col, idx) => {
      const seg = encodeVlq(col - prevCol) + encodeVlq(0) + encodeVlq(idx === 0 ? 1 : 0) + encodeVlq(idx === 0 ? 0 : 10);
      prevCol = col;
      return seg;
    }).join(',');
    const line2Segs = encodeVlq(6) + encodeVlq(0) + encodeVlq(1) + encodeVlq(-40);
    const mapText = JSON.stringify({ version: 3, sources: ['src.ts'], mappings: `;${line1Segs};${line2Segs}` });

    const { code: rewritten, map } = rewriteDynamicImportsWithMap(code, mapText);
    expect(rewritten).toContain('__meta.import("x")');
    expect(rewritten).toContain('__meta.import("y")');
    expect(map).toBeTruthy();

    const rewrittenLines = rewritten.split('\n');
    const decoded = decodeSegments(JSON.parse(map ?? '').mappings);
    expect(decoded[0]).toEqual([]);

    // Line 1: token columns must match the exact new positions in `rewrittenLines[1]`
    const expectedNewCols = [
      rewrittenLines[1].indexOf('const a'),
      rewrittenLines[1].indexOf('__meta.import("x")'),
      rewrittenLines[1].indexOf('"x"'),
      rewrittenLines[1].indexOf('__meta.import("y")'),
      rewrittenLines[1].indexOf('boom()'),
    ];
    expect(decoded[1].map((s) => s.genCol)).toEqual(expectedNewCols);
    // Original source coordinates are completely preserved
    expect(decoded[1].map((s) => [s.origLine, s.origCol])).toEqual([
      [1, 0],
      [1, 10],
      [1, 20],
      [1, 30],
      [1, 40],
    ]);
    // Line 2 had no edits and passes through untouched
    expect(decoded[2][0].genCol).toBe(6);
    expect([decoded[2][0].origLine, decoded[2][0].origCol]).toEqual([2, 0]);
  });

  it('ignores string literals containing "import(" and leaves the sourcemap untouched', () => {
    const code = 'const msg = "import(not-a-call)";';
    const mapText = JSON.stringify({ version: 3, sources: ['a.ts'], mappings: 'AAAA' });
    const { code: out, map } = rewriteDynamicImportsWithMap(code, mapText);
    expect(out).toBe(code);
    expect(map).toBe(mapText);
  });

  it('returns the original map when no edits apply', () => {
    const mapText = JSON.stringify({ version: 3, sources: ['a.ts'], mappings: 'AAAA' });
    expect(shiftSourcemapColumns(mapText, new Map(), 7)).toBe(mapText);
  });
});
