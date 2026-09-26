// The settings popover's size is the author's: a grip in its free corner resizes it, and the
// size they last asked for is remembered (localStorage) for every popover after. It is a WISH,
// not a fixed box — placePopover still fits it beside the block, and a popover opened by a
// screen edge or in the dock corner gets only the room there is. Plain geometry, stage pixels.
import type { IPopoverPlacement } from './popoverPlacement';

export interface IPopoverSize {
  readonly width: number;
  /** null — as tall as the form, up to the room there is */
  readonly height: number | null;
}

export const DEFAULT_POPOVER_SIZE: IPopoverSize = { width: 340, height: null };
export const MIN_POPOVER_WIDTH = 240;
export const MIN_POPOVER_HEIGHT = 120;

const STORAGE_KEY = 'distrojs:editor:settings-popover-size';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** the remembered size; anything unreadable (no storage, a private window, junk) is the default */
export function readPopoverSize(storage: Pick<Storage, 'getItem'> | null | undefined): IPopoverSize {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_POPOVER_SIZE;
    const parsed = JSON.parse(raw) as { width?: unknown; height?: unknown };
    if (!finite(parsed.width)) return DEFAULT_POPOVER_SIZE;
    return {
      width: Math.max(MIN_POPOVER_WIDTH, parsed.width),
      height: finite(parsed.height) ? Math.max(MIN_POPOVER_HEIGHT, parsed.height) : null,
    };
  } catch {
    return DEFAULT_POPOVER_SIZE;
  }
}

export function writePopoverSize(storage: Pick<Storage, 'setItem'> | null | undefined, size: IPopoverSize): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(size));
  } catch {
    // no storage (a private window, a quota) — the size lives until the page reloads
  }
}

/** which corner is free to move: the one away from the block and from the stage edge it hugs */
export interface IGripCorner {
  readonly horizontal: 'left' | 'right';
  readonly vertical: 'top' | 'bottom';
}

export function gripCornerOf(placement: IPopoverPlacement): IGripCorner {
  return {
    // left of the block, or docked to the right edge: the right edge stays, the left one moves.
    // Above the block the grip rides the TOP edge, and its right end belongs to the close button
    // — there the left edge moves (a popover above or below is only clamped sideways anyway)
    horizontal: placement.side === 'left' || placement.side === 'dock' || placement.fromBottom ? 'left' : 'right',
    // above the block the popover hangs from its bottom edge — the top one moves
    vertical: placement.fromBottom ? 'top' : 'bottom',
  };
}

export interface IResizedBox {
  readonly x: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The box while its grip is dragged by (dx, dy) from where the drag started: the edges opposite
 * the grip stay put, the size follows the pointer within the room the placement had.
 */
export function resizeBox(
  placement: IPopoverPlacement,
  start: { readonly width: number; readonly height: number },
  delta: { readonly dx: number; readonly dy: number },
  stage: { readonly width: number },
  margin = 8,
): IResizedBox {
  const corner = gripCornerOf(placement);
  const right = placement.x + placement.width; // the fixed edge when the grip is on the left
  const maxWidth = corner.horizontal === 'right' ? stage.width - margin - placement.x : right - margin;
  const wanted = start.width + (corner.horizontal === 'right' ? delta.dx : -delta.dx);
  const width = Math.max(Math.min(MIN_POPOVER_WIDTH, maxWidth), Math.min(maxWidth, wanted));
  const tall = start.height + (corner.vertical === 'bottom' ? delta.dy : -delta.dy);
  const height = Math.max(Math.min(MIN_POPOVER_HEIGHT, placement.maxHeight), Math.min(placement.maxHeight, tall));
  return { x: corner.horizontal === 'right' ? placement.x : right - width, width, height };
}
