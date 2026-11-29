// Tracks whether the previewed page is actively scrolling and tests box visibility against the stage.
export interface IScrollWatch {
  moved(): void;
  settled(): void;
  dispose(): void;
}

/** Reports scroll start/end transitions once per gesture, settling on measurement or lull timeout. */
export class ScrollWatch implements IScrollWatch {
  private moving = false;

  private lull: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onChange: (scrolling: boolean) => void,
    private readonly lullMs: number,
    private readonly timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> = globalThis,
  ) {}

  moved(): void {
    if (!this.moving) {
      this.moving = true;
      this.onChange(true);
    }
    if (this.lull !== null) this.timers.clearTimeout(this.lull);
    this.lull = this.timers.setTimeout(() => this.settled(), this.lullMs);
  }

  settled(): void {
    if (this.lull !== null) this.timers.clearTimeout(this.lull);
    this.lull = null;
    if (!this.moving) return;
    this.moving = false;
    this.onChange(false);
  }

  dispose(): void {
    if (this.lull !== null) this.timers.clearTimeout(this.lull);
    this.lull = null;
  }

  static outOfSight(
    box: { x: number; y: number; width: number; height: number },
    stage: { width: number; height: number },
  ): boolean {
    return box.y + box.height <= 0 || box.y >= stage.height || box.x + box.width <= 0 || box.x >= stage.width;
  }
}

/** @deprecated Use new ScrollWatch(...) instead. */
export function scrollWatch(
  onChange: (scrolling: boolean) => void,
  lullMs: number,
  timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> = globalThis,
): IScrollWatch {
  return new ScrollWatch(onChange, lullMs, timers);
}

/** @deprecated Use ScrollWatch.outOfSight(...) instead. */
export function outOfSight(
  box: { x: number; y: number; width: number; height: number },
  stage: { width: number; height: number },
): boolean {
  return ScrollWatch.outOfSight(box, stage);
}
