// The settings card steps aside while the page scrolls — told once at the start and once at the
// end, the end being the fresh measurement or, failing it, a lull — and while its block is out of sight.
import { describe, expect, it, vi } from 'vitest';
import { ScrollWatch } from '../tiles/canvas/scrollWatch';

describe('ScrollWatch', () => {
  it('tells the start once, the end on the fresh measurement, and nothing per frame', () => {
    const told: boolean[] = [];
    const watch = new ScrollWatch((s) => told.push(s), 600);
    watch.moved();
    watch.moved();
    watch.moved();
    expect(told).toEqual([true]);
    watch.settled();
    watch.settled();
    expect(told).toEqual([true, false]);
    watch.dispose();
  });

  it('ends by itself after a lull when no measurement comes', () => {
    vi.useFakeTimers();
    try {
      const told: boolean[] = [];
      const watch = new ScrollWatch((s) => told.push(s), 600);
      watch.moved();
      vi.advanceTimersByTime(500);
      watch.moved();
      vi.advanceTimersByTime(500);
      expect(told, 'still moving: the lull restarts').toEqual([true]);
      vi.advanceTimersByTime(200);
      expect(told).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ScrollWatch.outOfSight', () => {
  const stage = { width: 1000, height: 600 };
  it('a block wholly above, below or beside the stage is out of sight; any part in it is not', () => {
    expect(ScrollWatch.outOfSight({ x: 10, y: -200, width: 300, height: 150 }, stage)).toBe(true);
    expect(ScrollWatch.outOfSight({ x: 10, y: 650, width: 300, height: 150 }, stage)).toBe(true);
    expect(ScrollWatch.outOfSight({ x: 10, y: -100, width: 300, height: 150 }, stage)).toBe(false);
    expect(ScrollWatch.outOfSight({ x: 10, y: 590, width: 300, height: 150 }, stage)).toBe(false);
    expect(ScrollWatch.outOfSight({ x: 0, y: -2000, width: 1000, height: 5000 }, stage), 'taller than the stage, across it').toBe(false);
  });
});
