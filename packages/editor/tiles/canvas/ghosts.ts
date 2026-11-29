// Geometry helper for canvas insertion ghosts: determines whether siblings flow in a row or column.
export interface IGhostRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type TAxis = 'column' | 'row';

export const TAG_HEIGHT = 18;

/** Determines layout flow direction for a block among its measured siblings. */
export class GhostGeometry {
  static axisAmong(boxes: readonly (IGhostRect | undefined)[], index: number): TAxis {
    const self = boxes[index];
    if (!self) return 'column';
    return GhostGeometry.isBeside(boxes[index - 1], self) || GhostGeometry.isBeside(self, boxes[index + 1])
      ? 'row'
      : 'column';
  }

  private static isBeside(a: IGhostRect | undefined, b: IGhostRect | undefined): boolean {
    if (!a || !b) return false;
    const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return overlap >= Math.min(a.height, b.height) / 2;
  }
}

/** @deprecated Use GhostGeometry.axisAmong(...) instead. */
export function axisAmong(boxes: readonly (IGhostRect | undefined)[], index: number): TAxis {
  return GhostGeometry.axisAmong(boxes, index);
}
