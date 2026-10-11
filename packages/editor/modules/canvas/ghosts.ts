// The overlay's GHOSTS — the places a block may go, tabs glued to the selected block's frame
// (canvas.component.tsx): which edges they go on is read off the boxes the preview reports.

/** a box on the overlay, in the preview's viewport coordinates */
export interface IGhostRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** which way the blocks of a slot run: one under another, or side by side */
export type TAxis = 'column' | 'row';

/** the selection's corner tags stand this tall over its top edge (canvas.css, .canvas-view__tag) */
export const TAG_HEIGHT = 18;

/**
 * Which way a block's slot runs, read off the blocks themselves: a neighbour standing BESIDE the
 * block (sharing at least half its height) means a row. Styles are not read — the editor never
 * reads them back (a jsdom page would hang on it) and the geometry already says it. A lone block
 * has no neighbour to tell: it is taken to be in a column, the common case.
 */
export function axisAmong(boxes: readonly (IGhostRect | undefined)[], index: number): TAxis {
  const self = boxes[index];
  if (!self) return 'column';
  const beside = (a: IGhostRect | undefined, b: IGhostRect | undefined): boolean => {
    if (!a || !b) return false;
    const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return overlap >= Math.min(a.height, b.height) / 2;
  };
  return beside(boxes[index - 1], self) || beside(self, boxes[index + 1]) ? 'row' : 'column';
}
