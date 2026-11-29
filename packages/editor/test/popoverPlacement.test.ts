// Where the settings popover goes: beside the block on the roomier side, never over it; above or
// below when the sides are too narrow; docked in the corner when nothing fits.
import { describe, expect, it } from 'vitest';
import { PopoverPlacer } from '../tiles/canvas/popoverPlacement';

const stage = { width: 1200, height: 800 };

describe('PopoverPlacer.place', () => {
  it('beside the block, on the side with more room, level with its top', () => {
    const right = PopoverPlacer.place({ x: 100, y: 200, width: 300, height: 100 }, stage);
    expect(right).toMatchObject({ side: 'right', x: 408, y: 200, width: 340 });
    const left = PopoverPlacer.place({ x: 800, y: 200, width: 300, height: 100 }, stage);
    expect(left).toMatchObject({ side: 'left', x: 800 - 8 - 340 });
  });

  it('below or above a block as wide as the stage, whichever has more room', () => {
    expect(PopoverPlacer.place({ x: 0, y: 100, width: 1200, height: 80 }, stage)).toMatchObject({ side: 'below', y: 188, fromBottom: false });
    expect(PopoverPlacer.place({ x: 0, y: 600, width: 1200, height: 80 }, stage)).toMatchObject({ side: 'above', y: 592, fromBottom: true });
  });

  it('docked in the corner when nothing fits — the page root, or a block not measured', () => {
    expect(PopoverPlacer.place({ x: 0, y: 0, width: 1200, height: 800 }, stage, { top: 44 })).toMatchObject({ side: 'dock', x: 1200 - 8 - 340, y: 44 });
    expect(PopoverPlacer.place(null, stage).side).toBe('dock');
  });

  it('a block scrolled half out of view keeps the popover inside the stage', () => {
    const beside = PopoverPlacer.place({ x: 100, y: -300, width: 300, height: 500 }, stage);
    expect(beside.y).toBeGreaterThanOrEqual(8);
    expect(beside.y + beside.maxHeight).toBeLessThanOrEqual(800);
  });
});

describe('PopoverPlacer.place: a tall form', () => {
  const stage = { width: 1200, height: 800 };

  it('beside a block low on the stage, moves up as far as its content needs — and no further than the top', () => {
    const low = { x: 100, y: 600, width: 300, height: 100 };
    expect(PopoverPlacer.place(low, stage).y, 'without a known height: at least the least height above the bottom').toBe(800 - 8 - 220);
    const tall = PopoverPlacer.place(low, stage, { contentHeight: 500 });
    expect(tall.y).toBe(800 - 8 - 500);
    expect(tall.y + tall.maxHeight).toBe(792);
    expect(PopoverPlacer.place(low, stage, { contentHeight: 5000, top: 44 }).y, 'taller than the stage: from the top').toBe(44);
    expect(PopoverPlacer.place({ x: 100, y: 100, width: 300, height: 100 }, stage, { contentHeight: 300 }).y, 'room enough: level with the block').toBe(100);
  });
});

describe('a popover laid against its block', () => {
  const stage = { width: 1200, height: 800 };

  it('laps over the frame below and beside, and stands clear of the corner tags above', () => {
    const joined = { gap: -2, gapAbove: 18 };
    expect(PopoverPlacer.place({ x: 0, y: 100, width: 1200, height: 80 }, stage, joined), 'flush with a block at the very edge')
      .toMatchObject({ side: 'below', x: 0, y: 178 });
    expect(PopoverPlacer.place({ x: 0, y: 600, width: 1200, height: 80 }, stage, joined)).toMatchObject({ side: 'above', y: 582, fromBottom: true });
    expect(PopoverPlacer.place({ x: 100, y: 200, width: 300, height: 100 }, stage, joined)).toMatchObject({ side: 'right', x: 398 });
  });

  it('joins it along the stretch of its edge that runs by the frame', () => {
    const block = { x: 100, y: 200, width: 300, height: 100 };
    expect(PopoverPlacer.seamOf({ x: 50, y: 298, width: 340, maxHeight: 400, fromBottom: false, side: 'below' }, block), 'below, a little to the left')
      .toEqual({ edge: 'top', from: 50, to: 340 });
    expect(PopoverPlacer.seamOf({ x: 398, y: 150, width: 340, maxHeight: 600, fromBottom: false, side: 'right' }, block), 'beside, a little higher')
      .toEqual({ edge: 'left', from: 50, to: 150 });
    expect(PopoverPlacer.seamOf({ x: 0, y: 182, width: 340, maxHeight: 180, fromBottom: true, side: 'above' }, block), 'above the tags: apart').toBeNull();
    expect(PopoverPlacer.seamOf({ x: 852, y: 8, width: 340, maxHeight: 700, fromBottom: false, side: 'dock' }, block), 'docked: apart').toBeNull();
  });
});
