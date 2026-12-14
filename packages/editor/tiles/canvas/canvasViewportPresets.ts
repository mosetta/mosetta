// The Canvas VIEWPORT PRESETS — how wide the preview iframe is drawn. Desktop gives it the
// stage's own width; Tablet and Mobile give it a device's real width, 768 and 390 CSS pixels,
// so the page inside answers its media queries exactly as it would on that device. The width is
// never faked by a `transform: scale`: a scaled frame keeps the viewport it had, and the page
// inside would go on answering the DESKTOP media queries.
// The choice is the author's — remembered in localStorage and shared by every canvas of the
// workbench (useCanvasViewportPreset.ts reads it), so it survives a reload and the road from one
// page to another.
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';

export type TViewportPreset = 'desktop' | 'tablet' | 'mobile';

export interface IViewportPreset {
  readonly id: TViewportPreset;
  readonly label: string;
  /** the frame's real width in CSS pixels; null — as wide as the stage */
  readonly width: number | null;
  /** what the choice does, in the words of its tooltip */
  readonly hint: string;
}

export const VIEWPORT_STORAGE_KEY = 'mosetta:editor:canvas-viewport';

/** The author's viewport choice as every canvas of one workbench sees it. */
export interface IViewportPresetStore {
  snapshot(): TViewportPreset;
  subscribe(listener: () => void): () => void;
  select(next: TViewportPreset): void;
}

export const VIEWPORT_PRESET_TOKEN = new SingleDiToken<IViewportPresetStore>('@mosetta/editor/viewport-preset');

/** The three presets, and the remembered choice read from or written to localStorage. */
export class ViewportPresets {
  static readonly ALL: readonly IViewportPreset[] = [
    { id: 'desktop', label: 'Desktop', width: null, hint: 'Desktop — the page as wide as this canvas' },
    { id: 'tablet', label: 'Tablet', width: 768, hint: 'Tablet — the page 768\u00A0px wide, the width of a tablet' },
    { id: 'mobile', label: 'Mobile', width: 390, hint: 'Mobile — the page 390\u00A0px wide, the width of a phone' },
  ];

  static readonly DEFAULT: TViewportPreset = 'desktop';

  static of(id: unknown): IViewportPreset {
    return ViewportPresets.ALL.find((preset) => preset.id === id) ?? ViewportPresets.ALL[0];
  }

  /** a device preset: the frame gets its own real width instead of the stage's */
  static isDevice(id: unknown): boolean {
    return ViewportPresets.of(id).width !== null;
  }

  /** the frame's real width on a stage `stageWidth` wide */
  static frameWidthOf(id: TViewportPreset, stageWidth: number): number {
    return ViewportPresets.of(id).width ?? stageWidth;
  }

  static localStorageOrNull(): Storage | null {
    try {
      return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
      // fallback: sandboxed or blocked storage returns null so the default applies
      return null;
    }
  }

  static read(storage: Pick<Storage, 'getItem'> | null | undefined): TViewportPreset {
    try {
      const raw = storage?.getItem(VIEWPORT_STORAGE_KEY);
      const known = ViewportPresets.ALL.find((preset) => preset.id === raw);
      return known ? known.id : ViewportPresets.DEFAULT;
    } catch {
      // fallback: unreadable or corrupt storage resets to the default preset
      return ViewportPresets.DEFAULT;
    }
  }

  static write(storage: Pick<Storage, 'setItem'> | null | undefined, preset: TViewportPreset): void {
    try {
      storage?.setItem(VIEWPORT_STORAGE_KEY, preset);
    } catch {
      // safe: blocked storage or quota exceeded only forfeits persistence across reloads
    }
  }
}

/**
 * One choice for every canvas of a workbench: the author picks a preset once and each canvas
 * follows, mounted before the pick or after it. Without a usable storage the choice still holds
 * for as long as the page lives.
 */
export class ViewportPresetStore implements IViewportPresetStore {
  private readonly listeners = new Set<() => void>();

  private current: TViewportPreset;

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null) {
    this.current = ViewportPresets.read(storage);
  }

  readonly snapshot = (): TViewportPreset => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly select = (next: TViewportPreset): void => {
    if (next === this.current) return;
    this.current = next;
    ViewportPresets.write(this.storage, next);
    for (const listener of this.listeners) listener();
  };
}

/** The workbench's one viewport store, registered on first use (tests may register their own). */
export function ensureViewportPreset(di: DiContainer): IViewportPresetStore {
  if (!di.hasByToken(VIEWPORT_PRESET_TOKEN)) {
    di.registerValueOfToken(VIEWPORT_PRESET_TOKEN, new ViewportPresetStore(ViewportPresets.localStorageOrNull()));
  }
  return di.getByToken(VIEWPORT_PRESET_TOKEN);
}

