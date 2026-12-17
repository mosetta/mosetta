// Pure keyboard navigation model for WAI-ARIA tablists (Tabs and SegmentedControl).

export interface ITabEntry {
  readonly value: string;
  readonly disabled?: boolean;
}

/** Computes next focusable tab index for ArrowLeft, ArrowRight, Home, and End keys. */
export class TabsModel {
  static nextIndex(items: readonly ITabEntry[], currentIndex: number, key: string): number {
    const enabled: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i]?.disabled) enabled.push(i);
    }
    if (enabled.length === 0) return -1;

    if (key === 'Home') return enabled[0];
    if (key === 'End') return enabled[enabled.length - 1];
    if (key !== 'ArrowRight' && key !== 'ArrowLeft') return -1;

    const pos = enabled.indexOf(currentIndex);
    if (pos < 0) return enabled[0];
    const step = key === 'ArrowRight' ? 1 : -1;
    const nextPos = (pos + step + enabled.length) % enabled.length;
    return enabled[nextPos];
  }
}
