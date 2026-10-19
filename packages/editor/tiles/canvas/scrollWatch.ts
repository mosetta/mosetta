// Whether the previewed page is being scrolled: from its first move until a fresh measurement
// arrives (the preview's agent measures once the page settles) — or, should none come (a
// cross-origin preview, a stalled agent), until a lull. It tells only the START and the END:
// a scroll moves the page every frame, and a state change per frame is what makes an editor lag.
export interface IScrollWatch {
  /** the page moved */
  moved(): void;
  /** a fresh measurement arrived: the scroll is over */
  settled(): void;
  dispose(): void;
}

export function scrollWatch(onChange: (scrolling: boolean) => void, lullMs: number, timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> = globalThis): IScrollWatch {
  let moving = false;
  let lull: ReturnType<typeof setTimeout> | null = null;
  const settled = (): void => {
    if (lull !== null) timers.clearTimeout(lull);
    lull = null;
    if (!moving) return;
    moving = false;
    onChange(false);
  };
  return {
    moved() {
      if (!moving) {
        moving = true;
        onChange(true);
      }
      if (lull !== null) timers.clearTimeout(lull);
      lull = timers.setTimeout(settled, lullMs);
    },
    settled,
    dispose() {
      if (lull !== null) timers.clearTimeout(lull);
      lull = null;
    },
  };
}

/** a box out of the stage's sight: wholly above, below or beside it */
export function outOfSight(box: { x: number; y: number; width: number; height: number }, stage: { width: number; height: number }): boolean {
  return box.y + box.height <= 0 || box.y >= stage.height || box.x + box.width <= 0 || box.x >= stage.width;
}
