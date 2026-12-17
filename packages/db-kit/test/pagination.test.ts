import { CallerFetchError } from '@mosetta/server-action/core';
import { describe, expect, it } from 'vitest';
import { clampPageLimit, decodeCursor, encodeCursor, paginateCursor } from '../src/db-kit';

describe('clampPageLimit', () => {
  it('clamps undefined, non-finite, non-positive, fractional, and oversized limits safely', () => {
    expect(clampPageLimit(undefined)).toBe(50);
    expect(clampPageLimit(Number.NaN)).toBe(50);
    expect(clampPageLimit(Number.POSITIVE_INFINITY)).toBe(50);
    expect(clampPageLimit(0)).toBe(1);
    expect(clampPageLimit(-10)).toBe(1);
    expect(clampPageLimit(12.9)).toBe(12);
    expect(clampPageLimit(9999)).toBe(200);
    expect(clampPageLimit(undefined, { defaultLimit: 25, maxLimit: 100 })).toBe(25);
    expect(clampPageLimit(500, { defaultLimit: 25, maxLimit: 100 })).toBe(100);
    expect(clampPageLimit(undefined, { defaultLimit: 500, maxLimit: 30 })).toBe(30);
    expect(clampPageLimit(undefined, { defaultLimit: -1, maxLimit: 0 })).toBe(50);
  });
});

describe('cursor codec', () => {
  it('round-trips primitive, composite, and UTF-8 values through base64url', () => {
    const samples = ['item-01', 123, { createdAt: '2026-12-17T00:00:00Z', id: 'привет-🚀' }];
    for (const sample of samples) {
      const token = encodeCursor(sample);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeCursor(token)).toEqual(sample);
    }
  });

  it('rejects malformed or schema-invalid cursors with 400 CallerFetchError', () => {
    for (const bad of ['', 'not+valid/base64=', '!!!', encodeCursor('x').slice(0, 1), 'e30x']) {
      expect(() => decodeCursor(bad)).toThrow(CallerFetchError);
      try {
        decodeCursor(bad);
      } catch (caught) {
        expect((caught as CallerFetchError).status).toBe(400);
        expect((caught as CallerFetchError).code).toBe('INVALID_CURSOR');
      }
    }
    const numberToken = encodeCursor(42);
    expect(() => decodeCursor<string>(numberToken, (v): v is string => typeof v === 'string')).toThrow(CallerFetchError);
  });
});

describe('paginateCursor', () => {
  it('walks all pages via limit + 1 without duplicates, skips, or OFFSET', async () => {
    const dataset = Array.from({ length: 25 }, (_, i) => ({
      id: `doc-${String(i).padStart(3, '0')}`,
      seq: i,
    }));
    const requestedLimits: number[] = [];
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const page = await paginateCursor({
        cursor,
        limit: 7,
        cursorOf: (item) => item.id,
        validateCursor: (v): v is string => typeof v === 'string',
        fetch: ({ cursor: after, limit }) => {
          requestedLimits.push(limit);
          const filtered = after ? dataset.filter((row) => row.id > after) : dataset;
          return Promise.resolve(filtered.slice(0, limit));
        },
      });
      pages += 1;
      for (const item of page.items) seen.push(item.id);
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(cursor !== null);
    } while (cursor !== null);

    expect(pages).toBe(4);
    expect(requestedLimits).toEqual([8, 8, 8, 8]);
    expect(seen).toEqual(dataset.map((row) => row.id));
  });

  it('returns hasMore: false and nextCursor: null when total is an exact multiple of limit or empty', async () => {
    const exact = ['a', 'b', 'c', 'd'];
    const p1 = await paginateCursor({
      limit: 2,
      cursorOf: (x) => x,
      fetch: ({ limit }) => Promise.resolve(exact.slice(0, limit)),
    });
    expect(p1.items).toEqual(['a', 'b']);
    expect(p1.hasMore).toBe(true);

    const p2 = await paginateCursor({
      cursor: p1.nextCursor,
      limit: 2,
      cursorOf: (x) => x,
      fetch: ({ cursor, limit }) => Promise.resolve(exact.filter((x) => !cursor || x > cursor).slice(0, limit)),
    });
    expect(p2.items).toEqual(['c', 'd']);
    expect(p2.hasMore).toBe(false);
    expect(p2.nextCursor).toBeNull();

    const empty = await paginateCursor<string, string>({
      limit: 10,
      cursorOf: (x) => x,
      fetch: () => Promise.resolve([]),
    });
    expect(empty).toEqual({ items: [], nextCursor: null, hasMore: false });
  });
});
