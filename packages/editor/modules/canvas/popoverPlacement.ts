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
  /** the distance from the block — negative laps over its frame, so the two join (see seamOf) */
  readonly gap?: number;
  /** the distance above the block, when it differs (the selection's corner tags stand there) */
  readonly gapAbove?: number;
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
  const gapAbove = options.gapAbove ?? gap;
  const width = Math.max(200, Math.min(options.width ?? 340, stage.width - 2 * margin));
  const bottomEdge = stage.height - margin;
  const dock: IPopoverPlacement = {
    x: stage.width - margin - width, y: top, width, maxHeight: Math.max(minHeight, bottomEdge - top), fromBottom: false, side: 'dock',
  };
  if (!box) return dock;

  const roomRight = stage.width - margin - (box.x + box.width + gap);
  const roomLeft = box.x - gap - margin;
  const roomBelow = bottomEdge - (box.y + box.height + gap);
  const roomAbove = box.y - gapAbove - top;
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
  // under or over the block, flush with its left edge — the stage's margin gives way to a block
  // standing at the very edge, or the two would join with a step
  const x = clamp(box.x, Math.min(margin, Math.max(0, box.x)), stage.width - margin - width);
  if (Math.max(roomBelow, roomAbove) >= minHeight) {
    return roomBelow >= roomAbove
      ? { x, y: box.y + box.height + gap, width, maxHeight: roomBelow, fromBottom: false, side: 'below' }
      : { x, y: box.y - gapAbove, width, maxHeight: roomAbove, fromBottom: true, side: 'above' };
  }
  return dock;
}

/**
 * Where a popover laid against its block JOINS it: the stretch of the popover's own edge that
 * runs along the block's frame — there the popover draws no border of its own, and its body covers
 * the frame's, so frame and popover read as one piece. In the popover's own pixels along that edge;
 * null when they do not touch (docked, above the block's corner tags).
 */
export interface ISeam {
  readonly edge: 'top' | 'left' | 'right';
  readonly from: number;
  readonly to: number;
}

export function seamOf(place: IPopoverPlacement, box: IRect): ISeam | null {
  if (place.side === 'below') {
    const from = Math.max(box.x, place.x) - place.x;
    const to = Math.min(box.x + box.width, place.x + place.width) - place.x;
    return to > from ? { edge: 'top', from, to } : null;
  }
  if (place.side === 'right' || place.side === 'left') {
    const from = Math.max(0, box.y - place.y);
    const to = box.y + box.height - place.y;
    return to > from ? { edge: place.side === 'right' ? 'left' : 'right', from, to } : null;
  }
  return null;
}
