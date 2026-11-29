// The ghosts' geometry: which way a block's neighbours run — top and bottom tabs for a column,
// left and right for a row.
import { describe, expect, it } from 'vitest';
import { GhostGeometry } from '../tiles/canvas/ghosts';

const box = (x: number, y: number, width = 100, height = 40) => ({ x, y, width, height });

describe('GhostGeometry.axisAmong', () => {
  it('blocks one under another run in a column', () => {
    expect(GhostGeometry.axisAmong([box(0, 0), box(0, 50), box(0, 100)], 1)).toBe('column');
  });

  it('a neighbour beside the block, sharing at least half its height, makes a row', () => {
    expect(GhostGeometry.axisAmong([box(0, 0), box(110, 0), box(220, 0)], 1)).toBe('row');
    expect(GhostGeometry.axisAmong([box(0, 0), box(110, 10)], 0), 'a little offset is still beside').toBe('row');
    expect(GhostGeometry.axisAmong([box(0, 0, 100, 40), box(110, 30, 100, 40)], 0), 'barely touching is not').toBe('column');
  });

  it('a wrapped grid reads as a row from either end of a line', () => {
    const grid = [box(0, 0), box(110, 0), box(0, 50), box(110, 50)];
    expect(GhostGeometry.axisAmong(grid, 1)).toBe('row');
    expect(GhostGeometry.axisAmong(grid, 2)).toBe('row');
  });

  it('a lone block, or one not drawn, is taken to be in a column', () => {
    expect(GhostGeometry.axisAmong([box(0, 0)], 0)).toBe('column');
    expect(GhostGeometry.axisAmong([undefined, box(0, 0)], 0)).toBe('column');
  });
});
