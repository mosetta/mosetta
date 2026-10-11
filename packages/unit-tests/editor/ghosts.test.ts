// The ghosts' geometry: which way a block's neighbours run, and where the room a new block would
// take stands next to it.
import { describe, expect, it } from 'vitest';
import { axisAmong, GHOST_GAP, GHOST_SIZE, ghostBeside, TAG_HEIGHT } from '../../editor/modules/canvas/ghosts';

const box = (x: number, y: number, width = 100, height = 40) => ({ x, y, width, height });

describe('axisAmong', () => {
  it('blocks one under another run in a column', () => {
    expect(axisAmong([box(0, 0), box(0, 50), box(0, 100)], 1)).toBe('column');
  });

  it('a neighbour beside the block, sharing at least half its height, makes a row', () => {
    expect(axisAmong([box(0, 0), box(110, 0), box(220, 0)], 1)).toBe('row');
    expect(axisAmong([box(0, 0), box(110, 10)], 0), 'a little offset is still beside').toBe('row');
    expect(axisAmong([box(0, 0, 100, 40), box(110, 30, 100, 40)], 0), 'barely touching is not').toBe('column');
  });

  it('a wrapped grid reads as a row from either end of a line', () => {
    const grid = [box(0, 0), box(110, 0), box(0, 50), box(110, 50)];
    expect(axisAmong(grid, 1)).toBe('row');
    expect(axisAmong(grid, 2)).toBe('row');
  });

  it('a lone block, or one not drawn, is taken to be in a column', () => {
    expect(axisAmong([box(0, 0)], 0)).toBe('column');
    expect(axisAmong([undefined, box(0, 0)], 0)).toBe('column');
  });
});

describe('ghostBeside', () => {
  const block = box(50, 200, 300, 60);

  it('in a column: a strip across the span, above the corner tags or just below the block', () => {
    expect(ghostBeside(block, 'column', 'start', { x: 0, width: 800 }))
      .toEqual({ x: 0, y: 200 - TAG_HEIGHT - GHOST_SIZE, width: 800, height: GHOST_SIZE });
    expect(ghostBeside(block, 'column', 'end', null))
      .toEqual({ x: 50, y: 260 + GHOST_GAP, width: 300, height: GHOST_SIZE });
  });

  it('in a row: a strip as tall as the block, to its left or right', () => {
    expect(ghostBeside(block, 'row', 'start', null)).toEqual({ x: 50 - GHOST_SIZE - GHOST_GAP, y: 200, width: GHOST_SIZE, height: 60 });
    expect(ghostBeside(block, 'row', 'end', null)).toEqual({ x: 350 + GHOST_GAP, y: 200, width: GHOST_SIZE, height: 60 });
  });

  it('never above the page or left of it', () => {
    expect(ghostBeside(box(0, 10), 'column', 'start', null).y).toBe(0);
    expect(ghostBeside(box(5, 10), 'row', 'start', null).x).toBe(0);
  });
});
