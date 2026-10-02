// Where the settings popover goes: beside the selected block, on the side with the most room,
// never over the block itself — the author types and watches the block change. When no side
// fits (the page root, a block as wide as the page and as tall as the screen), it docks in the
// top-right corner of the stage and covers what it must. Beside a block it grows to what its
// content needs: a form taller than the room below the block's top moves up to fit, as far as
// the stage allows. Plain geometry, in stage pixels.

export interface IRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface IPopoverPlacement {
  readonly x: number;
  /** the popover's top edge — or, when `fromBottom`, its bottom edge */
  readonly y: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly fromBottom: boolean;
  readonly side: 'right' | 'left' | 'below' | 'above' | 'dock';
}

export interface IPlacementOptions {
  readonly width?: number;
  readonly gap?: number;
  readonly margin?: number;
  /** the least height worth opening a popover above or below a block */
  readonly minHeight?: number;
  /** stage pixels reserved at the top (the providers' chrome) */
  readonly top?: number;
  /** how tall the content would be with room enough — beside a block, it moves up to fit */
  readonly contentHeight?: number;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

export function placePopover(box: IRect | null, stage: { width: number; height: number }, options: IPlacementOptions = {}): IPopoverPlacement {
  const { gap = 8, margin = 8, minHeight = 220, top = margin, contentHeight = 0 } = options;
  const width = Math.max(200, Math.min(options.width ?? 340, stage.width - 2 * margin));
  const bottomEdge = stage.height - margin;
  const dock: IPopoverPlacement = {
    x: stage.width - margin - width, y: top, width, maxHeight: Math.max(minHeight, bottomEdge - top), fromBottom: false, side: 'dock',
  };
  if (!box) return dock;

  const roomRight = stage.width - margin - (box.x + box.width + gap);
  const roomLeft = box.x - gap - margin;
  const roomBelow = bottomEdge - (box.y + box.height + gap);
  const roomAbove = box.y - gap - top;
  // beside: level with the block's top — or higher, as far as the content needs — inside the stage
  const besideTop = clamp(Math.min(box.y, bottomEdge - contentHeight), top, Math.max(top, bottomEdge - minHeight));
  if (roomRight >= width || roomLeft >= width) {
    const right = roomRight >= roomLeft;
    return {
      x: right ? box.x + box.width + gap : box.x - gap - width,
      y: besideTop,
      width,
      maxHeight: bottomEdge - besideTop,
      fromBottom: false,
      side: right ? 'right' : 'left',
    };
  }
  const x = clamp(box.x, margin, stage.width - margin - width);
  if (Math.max(roomBelow, roomAbove) >= minHeight) {
    return roomBelow >= roomAbove
      ? { x, y: box.y + box.height + gap, width, maxHeight: roomBelow, fromBottom: false, side: 'below' }
      : { x, y: box.y - gap, width, maxHeight: roomAbove, fromBottom: true, side: 'above' };
  }
  return dock;
}
