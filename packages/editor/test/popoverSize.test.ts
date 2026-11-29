// The settings popover's size: the author's remembered wish, resized by a grip in the free
// corner, always within the room its placement had.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POPOVER_SIZE, MIN_POPOVER_HEIGHT, MIN_POPOVER_WIDTH, PopoverSizeStore,
} from '../tiles/canvas/popoverSize';
import { PopoverPlacer } from '../tiles/canvas/popoverPlacement';

const stage = { width: 1200, height: 800 };

const memoryStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
};

describe('popover size memory', () => {
  it('remembers the last size and reads the default when there is none or it is junk', () => {
    const storage = memoryStorage();
    expect(PopoverSizeStore.read(storage)).toEqual(DEFAULT_POPOVER_SIZE);
    PopoverSizeStore.write(storage, { width: 520, height: 400 });
    expect(PopoverSizeStore.read(storage)).toEqual({ width: 520, height: 400 });
    storage.setItem('mosetta:editor:settings-popover-size', '{not json');
    expect(PopoverSizeStore.read(storage)).toEqual(DEFAULT_POPOVER_SIZE);
    expect(PopoverSizeStore.read(null), 'no storage at all').toEqual(DEFAULT_POPOVER_SIZE);
  });

  it('never reads a size below the minimum, and survives a storage that throws', () => {
    const storage = memoryStorage();
    PopoverSizeStore.write(storage, { width: 10, height: 5 });
    expect(PopoverSizeStore.read(storage)).toEqual({ width: MIN_POPOVER_WIDTH, height: MIN_POPOVER_HEIGHT });
    const blocked = (): never => {
      throw new Error('blocked');
    };
    const throwing = { getItem: blocked, setItem: blocked };
    expect(PopoverSizeStore.read(throwing)).toEqual(DEFAULT_POPOVER_SIZE);
    expect(() => PopoverSizeStore.write(throwing, DEFAULT_POPOVER_SIZE)).not.toThrow();
  });
});

describe('the grip', () => {
  it('sits in the corner away from the block and from the edge the popover hugs', () => {
    const right = PopoverPlacer.place({ x: 100, y: 200, width: 300, height: 100 }, stage);
    expect(PopoverSizeStore.gripCornerOf(right)).toEqual({ horizontal: 'right', vertical: 'bottom' });
    const left = PopoverPlacer.place({ x: 800, y: 200, width: 300, height: 100 }, stage);
    expect(PopoverSizeStore.gripCornerOf(left)).toEqual({ horizontal: 'left', vertical: 'bottom' });
    const above = PopoverPlacer.place({ x: 0, y: 600, width: 1200, height: 80 }, stage);
    expect(PopoverSizeStore.gripCornerOf(above), 'hanging from its bottom edge, clear of the close button').toEqual({ horizontal: 'left', vertical: 'top' });
    expect(PopoverSizeStore.gripCornerOf(PopoverPlacer.place(null, stage)).horizontal, 'docked to the right edge').toBe('left');
  });

  it('keeps the edges opposite the grip in place while the size follows the pointer', () => {
    const right = PopoverPlacer.place({ x: 100, y: 200, width: 300, height: 100 }, stage);
    expect(PopoverSizeStore.resizeBox({ placement: right, start: { width: 340, height: 300 }, delta: { dx: 100, dy: 50 }, stage })).toEqual({ x: right.x, width: 440, height: 350 });
    const left = PopoverPlacer.place({ x: 800, y: 200, width: 300, height: 100 }, stage);
    const grown = PopoverSizeStore.resizeBox({ placement: left, start: { width: 340, height: 300 }, delta: { dx: -100, dy: 0 }, stage });
    expect(grown.width).toBe(440);
    expect(grown.x + grown.width, 'the right edge stays next to the block').toBe(left.x + left.width);
  });

  it('gives no more than the room the placement had, and no less than the minimum', () => {
    const right = PopoverPlacer.place({ x: 100, y: 200, width: 300, height: 100 }, stage);
    const huge = PopoverSizeStore.resizeBox({ placement: right, start: { width: 340, height: 300 }, delta: { dx: 5000, dy: 5000 }, stage });
    expect(huge.width, 'up to the stage edge').toBe(stage.width - 8 - right.x);
    expect(huge.height, 'up to the bottom of the stage').toBe(right.maxHeight);
    const tiny = PopoverSizeStore.resizeBox({ placement: right, start: { width: 340, height: 300 }, delta: { dx: -5000, dy: -5000 }, stage });
    expect(tiny).toMatchObject({ width: MIN_POPOVER_WIDTH, height: MIN_POPOVER_HEIGHT });
  });

  it('a remembered wide popover still opens beside a block only where it fits', () => {
    // 700 wide does not fit beside a block in the middle — the placement picks below instead
    const placed = PopoverPlacer.place({ x: 300, y: 100, width: 600, height: 100 }, stage, { width: 700 });
    expect(placed.side).toBe('below');
    expect(placed.width).toBe(700);
    // and never wider than the stage
    expect(PopoverPlacer.place(null, { width: 500, height: 800 }, { width: 700 }).width).toBe(500 - 16);
  });
});
