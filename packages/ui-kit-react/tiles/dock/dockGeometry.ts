// Pure geometric queries and shared structural types over dockview's serialized grid tree.
// Reads serialized dimensions rather than DOM pixels so headless/jsdom realms stay accurate.
import type { TDockPosition } from './dockCommon';

export type TDockDirection = 'left' | 'right' | 'above' | 'below' | 'within';

export interface IDockPanelSize {
  readonly initialWidth?: number;
  readonly initialHeight?: number;
}

export const DOCK_DIRECTION: Readonly<Record<TDockPosition, TDockDirection>> = {
  left: 'left',
  right: 'right',
  bottom: 'below',
  center: 'within',
};

// Sane default proportions for side groups (user drag overrides persist in the query param).
export const DOCK_SIDE_SIZE: Partial<Readonly<Record<TDockPosition, IDockPanelSize>>> = {
  left: { initialWidth: 280 },
  right: { initialWidth: 320 },
  bottom: { initialHeight: 200 },
};

/** What a dockview panel's params say about its content. */
export interface IPanelParams {
  /** The id of the dock child whose subtree fills the panel (authored panels, blank tabs). */
  readonly child?: string;
  /** A component opened by reference — rendered as a synthesized node, settings included. */
  readonly reference?: string;
  readonly settings?: Record<string, unknown>;
}

export interface ISerializedLeaf {
  readonly type: 'leaf';
  readonly data: { views: string[]; activeView?: string; id: string };
  readonly size?: number;
}

export interface ISerializedBranch {
  readonly type: 'branch';
  readonly data: TSerializedNode[];
  readonly size?: number;
}

export type TSerializedNode = ISerializedLeaf | ISerializedBranch;

export interface ISerializedGrid {
  readonly root: TSerializedNode;
  readonly width: number;
  readonly height: number;
  readonly orientation: unknown;
}

export interface ISerializedDock {
  readonly grid: ISerializedGrid;
  readonly panels?: Record<string, { readonly params?: IPanelParams }>;
}

export interface ILeafBox {
  readonly leaf: ISerializedLeaf;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface IGridBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly horizontal: boolean;
}

/** Edges within half a unit are treated as shared — serialized sizes are floating-point. */
const EDGE_EPSILON = 0.5;

/**
 * Pure geometric queries over dockview's serialized grid tree.
 * Computes bounding boxes and shared-edge adjacency regardless of nesting depth.
 */
export class DockGridGeometry {
  static leafBoxesOf(grid: ISerializedGrid): ILeafBox[] {
    const boxes: ILeafBox[] = [];
    const horizontal = String(grid.orientation) === 'HORIZONTAL';
    DockGridGeometry.collectBoxes(grid.root, {
      x: 0,
      y: 0,
      width: grid.width,
      height: grid.height,
      horizontal,
    }, boxes);
    return boxes;
  }

  static refViewOf(leaf: ISerializedLeaf): string {
    return leaf.data.activeView ?? leaf.data.views[0];
  }

  static widestBox(boxes: readonly ILeafBox[]): ILeafBox | null {
    return boxes.reduce<ILeafBox | null>(
      (best, box) => (box.width > (best?.width ?? -1) ? box : best),
      null,
    );
  }

  static sideNeighbours(
    boxes: readonly ILeafBox[],
    primaryId: string,
    side: 'left' | 'right',
  ): ILeafBox[] {
    const primaryBox = boxes.find((box) => box.leaf.data.views.includes(primaryId));
    if (!primaryBox) return [];
    const edge = side === 'left' ? primaryBox.x : primaryBox.x + primaryBox.width;
    return boxes.filter((box) => box.leaf !== primaryBox.leaf
      && Math.abs((side === 'left' ? box.x + box.width : box.x) - edge) < EDGE_EPSILON);
  }

  static verticalExtremes(boxes: readonly ILeafBox[]): { topmost: ILeafBox; bottommost: ILeafBox } | null {
    if (boxes.length === 0) return null;
    const topmost = boxes.reduce((best, box) => (box.y < best.y ? box : best));
    const bottommost = boxes.reduce(
      (best, box) => (box.y + box.height > best.y + best.height ? box : best),
    );
    return { topmost, bottommost };
  }

  private static collectBoxes(node: TSerializedNode, bounds: IGridBounds, out: ILeafBox[]): void {
    if (node.type === 'leaf') {
      out.push({ leaf: node, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
      return;
    }
    if (node.data.length === 0) return;
    let offset = 0;
    for (const child of node.data) {
      const span = bounds.horizontal ? bounds.width : bounds.height;
      const size = child.size ?? span / node.data.length;
      const next: IGridBounds = bounds.horizontal
        ? { x: bounds.x + offset, y: bounds.y, width: size, height: bounds.height, horizontal: false }
        : { x: bounds.x, y: bounds.y + offset, width: bounds.width, height: size, horizontal: true };
      DockGridGeometry.collectBoxes(child, next, out);
      offset += size;
    }
  }
}
