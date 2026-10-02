// Where the settings popover goes: beside the block on the roomier side, never over it; above or
// below when the sides are too narrow; docked in the corner when nothing fits.
import { describe, expect, it } from 'vitest';
import { placePopover } from '../../editor/modules/canvas/popoverPlacement';

const stage = { width: 1200, height: 800 };

describe('placePopover', () => {
  it('beside the block, on the side with more room, level with its top', () => {
    const right = placePopover({ x: 100, y: 200, width: 300, height: 100 }, stage);
    expect(right).toMatchObject({ side: 'right', x: 408, y: 200, width: 340 });
    const left = placePopover({ x: 800, y: 200, width: 300, height: 100 }, stage);
    expect(left).toMatchObject({ side: 'left', x: 800 - 8 - 340 });
  });

  it('below or above a block as wide as the stage, whichever has more room', () => {
    expect(placePopover({ x: 0, y: 100, width: 1200, height: 80 }, stage)).toMatchObject({ side: 'below', y: 188, fromBottom: false });
    expect(placePopover({ x: 0, y: 600, width: 1200, height: 80 }, stage)).toMatchObject({ side: 'above', y: 592, fromBottom: true });
  });

  it('docked in the corner when nothing fits — the page root, or a block not measured', () => {
    expect(placePopover({ x: 0, y: 0, width: 1200, height: 800 }, stage, { top: 44 })).toMatchObject({ side: 'dock', x: 1200 - 8 - 340, y: 44 });
    expect(placePopover(null, stage).side).toBe('dock');
  });

  it('a block scrolled half out of view keeps the popover inside the stage', () => {
    const beside = placePopover({ x: 100, y: -300, width: 300, height: 500 }, stage);
    expect(beside.y).toBeGreaterThanOrEqual(8);
    expect(beside.y + beside.maxHeight).toBeLessThanOrEqual(800);
  });
});

describe('placePopover: a tall form', () => {
  const stage = { width: 1200, height: 800 };

  it('beside a block low on the stage, moves up as far as its content needs — and no further than the top', () => {
    const low = { x: 100, y: 600, width: 300, height: 100 };
    expect(placePopover(low, stage).y, 'without a known height: at least the least height above the bottom').toBe(800 - 8 - 220);
    const tall = placePopover(low, stage, { contentHeight: 500 });
    expect(tall.y).toBe(800 - 8 - 500);
    expect(tall.y + tall.maxHeight).toBe(792);
    expect(placePopover(low, stage, { contentHeight: 5000, top: 44 }).y, 'taller than the stage: from the top').toBe(44);
    expect(placePopover({ x: 100, y: 100, width: 300, height: 100 }, stage, { contentHeight: 300 }).y, 'room enough: level with the block').toBe(100);
  });
});
