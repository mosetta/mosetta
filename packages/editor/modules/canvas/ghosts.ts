// Where the overlay's GHOSTS stand — the places a block may go, drawn as the room it would take
// (canvas.component.tsx). Pure geometry over the boxes the preview reports.

/** a box on the overlay, in the preview's viewport coordinates */
export interface IGhostRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** which way the blocks of a slot run: one under another, or side by side */
export type TAxis = 'column' | 'row';

/** how thick a ghost is across its axis — room for a label and a "+" */
export const GHOST_SIZE = 24;
/** how far a ghost stands off the edge it is next to */
export const GHOST_GAP = 2;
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

/**
 * Where the ghost next to a block stands. Above, it clears the selection's corner tags — stacked
 * ghost, tags, block reads top to bottom as "the new one goes here, over this". Across a column it
 * spans what the new block will span (the container, or the page for the page's own blocks).
 */
export function ghostBeside(box: IGhostRect, axis: TAxis, side: 'start' | 'end', span: { x: number; width: number } | null): IGhostRect {
  if (axis === 'row') {
    return {
      x: side === 'start' ? Math.max(0, box.x - GHOST_SIZE - GHOST_GAP) : box.x + box.width + GHOST_GAP,
      y: box.y,
      width: GHOST_SIZE,
      height: box.height,
    };
  }
  const x = span?.x ?? box.x;
  const width = span?.width ?? box.width;
  return side === 'start'
    ? { x, y: Math.max(0, box.y - TAG_HEIGHT - GHOST_SIZE), width, height: GHOST_SIZE }
    : { x, y: box.y + box.height + GHOST_GAP, width, height: GHOST_SIZE };
}
