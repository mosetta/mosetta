// Places settings and insert popovers beside, below, above, or docked over the stage.
export interface IRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface IPopoverPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly fromBottom: boolean;
  readonly side: 'right' | 'left' | 'below' | 'above' | 'dock';
}

export interface IPlacementOptions {
  readonly width?: number;
  readonly gap?: number;
  readonly gapAbove?: number;
  readonly margin?: number;
  readonly minHeight?: number;
  readonly top?: number;
  readonly contentHeight?: number;
}

export interface ISeam {
  readonly edge: 'top' | 'left' | 'right';
  readonly from: number;
  readonly to: number;
}

/** Computes non-overlapping popover placement and frame-joining seams in stage coordinates. */
export class PopoverPlacer {
  static place(
    box: IRect | null,
    stage: { width: number; height: number },
    options: IPlacementOptions = {},
  ): IPopoverPlacement {
    const gap = options.gap ?? 8;
    const margin = options.margin ?? 8;
    const minHeight = options.minHeight ?? 220;
    const top = options.top ?? margin;
    const contentHeight = options.contentHeight ?? 0;
    const gapAbove = options.gapAbove ?? gap;
    const width = Math.max(200, Math.min(options.width ?? 340, stage.width - 2 * margin));
    const bottomEdge = stage.height - margin;
    const dock: IPopoverPlacement = {
      x: stage.width - margin - width,
      y: top,
      width,
      maxHeight: Math.max(minHeight, bottomEdge - top),
      fromBottom: false,
      side: 'dock',
    };
    if (!box) return dock;

    const beside = PopoverPlacer.placeBeside({ box, stage, width, gap, margin, top, bottomEdge, minHeight, contentHeight });
    if (beside) return beside;

    return PopoverPlacer.placeVertical({ box, stage, width, gap, gapAbove, margin, top, bottomEdge, minHeight }) ?? dock;
  }

  static seamOf(place: IPopoverPlacement, box: IRect): ISeam | null {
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

  private static clamp(value: number, low: number, high: number): number {
    return Math.max(low, Math.min(high, value));
  }

  private static placeBeside(input: {
    readonly box: IRect;
    readonly stage: { width: number; height: number };
    readonly width: number;
    readonly gap: number;
    readonly margin: number;
    readonly top: number;
    readonly bottomEdge: number;
    readonly minHeight: number;
    readonly contentHeight: number;
  }): IPopoverPlacement | null {
    const { box, stage, width, gap, margin, top, bottomEdge, minHeight, contentHeight } = input;
    const roomRight = stage.width - margin - (box.x + box.width + gap);
    const roomLeft = box.x - gap - margin;
    if (roomRight < width && roomLeft < width) return null;
    const right = roomRight >= roomLeft;
    const y = PopoverPlacer.clamp(Math.min(box.y, bottomEdge - contentHeight), top, Math.max(top, bottomEdge - minHeight));
    return {
      x: right ? box.x + box.width + gap : box.x - gap - width,
      y,
      width,
      maxHeight: bottomEdge - y,
      fromBottom: false,
      side: right ? 'right' : 'left',
    };
  }

  private static placeVertical(input: {
    readonly box: IRect;
    readonly stage: { width: number; height: number };
    readonly width: number;
    readonly gap: number;
    readonly gapAbove: number;
    readonly margin: number;
    readonly top: number;
    readonly bottomEdge: number;
    readonly minHeight: number;
  }): IPopoverPlacement | null {
    const { box, stage, width, gap, gapAbove, margin, top, bottomEdge, minHeight } = input;
    const roomBelow = bottomEdge - (box.y + box.height + gap);
    const roomAbove = box.y - gapAbove - top;
    if (Math.max(roomBelow, roomAbove) < minHeight) return null;
    const x = PopoverPlacer.clamp(box.x, Math.min(margin, Math.max(0, box.x)), stage.width - margin - width);
    return roomBelow >= roomAbove
      ? { x, y: box.y + box.height + gap, width, maxHeight: roomBelow, fromBottom: false, side: 'below' }
      : { x, y: box.y - gapAbove, width, maxHeight: roomAbove, fromBottom: true, side: 'above' };
  }
}

/** @deprecated Use PopoverPlacer.place(...) instead. */
export function placePopover(
  box: IRect | null,
  stage: { width: number; height: number },
  options: IPlacementOptions = {},
): IPopoverPlacement {
  return PopoverPlacer.place(box, stage, options);
}

/** @deprecated Use PopoverPlacer.seamOf(...) instead. */
export function seamOf(place: IPopoverPlacement, box: IRect): ISeam | null {
  return PopoverPlacer.seamOf(place, box);
}
