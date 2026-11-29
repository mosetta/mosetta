// Persists the author's wished settings-popover size and computes grip-corner resize geometry.
import type { IPopoverPlacement } from './popoverPlacement';

export interface IPopoverSize {
  readonly width: number;
  readonly height: number | null;
}

export interface IGripCorner {
  readonly horizontal: 'left' | 'right';
  readonly vertical: 'top' | 'bottom';
}

export interface IResizedBox {
  readonly x: number;
  readonly width: number;
  readonly height: number;
}

export interface IResizeBoxOptions {
  readonly placement: IPopoverPlacement;
  readonly start: { readonly width: number; readonly height: number };
  readonly delta: { readonly dx: number; readonly dy: number };
  readonly stage: { readonly width: number };
  readonly margin?: number;
}

export const DEFAULT_POPOVER_SIZE: IPopoverSize = { width: 340, height: null };
export const MIN_POPOVER_WIDTH = 240;
export const MIN_POPOVER_HEIGHT = 120;

const STORAGE_KEY = 'mosetta:editor:settings-popover-size';
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Reads/writes persisted popover size preferences and computes grip-drag geometry. */
export class PopoverSizeStore {
  static localStorageOrNull(): Storage | null {
    try {
      return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
      // fallback: sandboxed or blocked storage returns null so defaults apply
      return null;
    }
  }

  static read(storage: Pick<Storage, 'getItem'> | null | undefined): IPopoverSize {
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
      // fallback: unreadable or corrupt storage payload resets to default popover size
      return DEFAULT_POPOVER_SIZE;
    }
  }

  static write(storage: Pick<Storage, 'setItem'> | null | undefined, size: IPopoverSize): void {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(size));
    } catch {
      // safe: blocked storage or quota exceeded only forfeits persistence across reloads
    }
  }

  static gripCornerOf(placement: IPopoverPlacement): IGripCorner {
    return {
      horizontal: placement.side === 'left' || placement.side === 'dock' || placement.fromBottom ? 'left' : 'right',
      vertical: placement.fromBottom ? 'top' : 'bottom',
    };
  }

  static resizeBox({ placement, start, delta, stage, margin = 8 }: IResizeBoxOptions): IResizedBox {
    const corner = PopoverSizeStore.gripCornerOf(placement);
    const right = placement.x + placement.width;
    const maxWidth = corner.horizontal === 'right' ? stage.width - margin - placement.x : right - margin;
    const wanted = start.width + (corner.horizontal === 'right' ? delta.dx : -delta.dx);
    const width = Math.max(Math.min(MIN_POPOVER_WIDTH, maxWidth), Math.min(maxWidth, wanted));
    const tall = start.height + (corner.vertical === 'bottom' ? delta.dy : -delta.dy);
    const height = Math.max(Math.min(MIN_POPOVER_HEIGHT, placement.maxHeight), Math.min(placement.maxHeight, tall));
    return { x: corner.horizontal === 'right' ? placement.x : right - width, width, height };
  }
}

/** @deprecated Use PopoverSizeStore.read(...) instead. */
export function readPopoverSize(storage: Pick<Storage, 'getItem'> | null | undefined): IPopoverSize {
  return PopoverSizeStore.read(storage);
}

/** @deprecated Use PopoverSizeStore.write(...) instead. */
export function writePopoverSize(storage: Pick<Storage, 'setItem'> | null | undefined, size: IPopoverSize): void {
  PopoverSizeStore.write(storage, size);
}

/** @deprecated Use PopoverSizeStore.gripCornerOf(...) instead. */
export function gripCornerOf(placement: IPopoverPlacement): IGripCorner {
  return PopoverSizeStore.gripCornerOf(placement);
}

/** @deprecated Use PopoverSizeStore.resizeBox(...) instead. */
export function resizeBox(
  ...args: [
    placement: IPopoverPlacement,
    start: { readonly width: number; readonly height: number },
    delta: { readonly dx: number; readonly dy: number },
    stage: { readonly width: number },
    margin?: number,
  ]
): IResizedBox {
  const [placement, start, delta, stage, margin] = args;
  return PopoverSizeStore.resizeBox({ placement, start, delta, stage, margin });
}
