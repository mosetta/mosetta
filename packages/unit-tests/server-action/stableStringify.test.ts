// stableStringify units: deterministic cache keys — recursive key sort,
// undefined-field drop. Previously pinned only indirectly through the hook suites.
import { describe, expect, it } from 'vitest';
import { stableStringify } from '../../server-action/src/client/stableStringify';

describe('stableStringify', () => {
  it('sorts object keys recursively — semantically equal inputs give one key', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } }))
      .toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
    expect(stableStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('drops undefined fields (an absent and an undefined field are the same input)', () => {
    expect(stableStringify({ a: 1, gone: undefined })).toBe(stableStringify({ a: 1 }));
  });

  it('keeps array ORDER significant', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
    expect(stableStringify({ list: [{ b: 1, a: 2 }] })).toBe('{"list":[{"a":2,"b":1}]}');
  });

  it('handles primitives and null; undefined input stays stable', () => {
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(7)).toBe('7');
    expect(stableStringify(undefined)).toBe('undefined');
  });
});
