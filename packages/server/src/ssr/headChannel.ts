// HeadChannel: the per-request head-writing channel of an ssr render — a keyed tag
// collector plus the pending-actions counter whose STABILIZED zero tells HeadTags (a Suspense
// boundary inside <head>) that the body settled and the collected tags may ship.
//
// The zero rules — without them the scheme races:
// - completeAction() must be called from the RETRY RENDER that consumed the resolved data
//   (idempotently — the caller guards with a flag): a cascading child action then increments
//   SYNCHRONOUSLY in the same render pass, cancelling the armed zero-check before any macrotask
//   can fire. Decrementing from a promise .then loses the race against the renderer's own retry
//   scheduling — zero would be observed before the render that writes the tags.
// - zero only counts once it SURVIVES a macrotask: reaching zero arms a setTimeout(0) check,
//   any increment before it fires cancels it.
// - a page with no actions: the check is armed on first use (HeadTags suspending / render
//   start) — the body renders synchronously, nothing increments, the same stable zero resolves
//   on the next macrotask. Nothing hangs, nothing resolves early.

export interface IHeadEntry {
  readonly tag: string;
  readonly attributes: Readonly<Record<string, string>>;
  /** RAW inner html — the WRITER escapes (e.g. safeJson for the action cache script) */
  readonly html?: string;
}

export class HeadChannel {
  private readonly tags = new Map<string, IHeadEntry>();

  private pending = 0;

  private armed = false;

  private zeroCheck: ReturnType<typeof setTimeout> | null = null;

  private guard: ReturnType<typeof setTimeout> | null = null;

  private resolveSettled!: () => void;

  private readonly settledPromise = new Promise<void>((r) => {
    this.resolveSettled = r; 
  });

  /** true once the counter's zero survived stabilization (or the guard force-resolved) */
  settled = false;

  /** true when the guard timeout force-resolved a hung render — the caller aborts the stream */
  forced = false;

  constructor(private readonly timeoutMs: number) {}

  /** key = tag identity: dedup, last write wins */
  addToHead(...args: [key: string, tag: string, attributes: Record<string, string>, html?: string]): void {
    const [key, tag, attributes, html] = args;
    this.tags.set(key, { tag, attributes, html });
  }

  entries(): ReadonlyArray<[string, IHeadEntry]> {
    return [...this.tags.entries()];
  }

  private readonly shippedSettings = new Map<string, Record<string, unknown>>();

  /** a node's settings as they ship in the envelope — keyed by node id, last write wins */
  shipSettings(nodeId: string, settings: Record<string, unknown>): void {
    this.shippedSettings.set(nodeId, settings);
  }

  shipped(): ReadonlyMap<string, Record<string, unknown>> {
    return this.shippedSettings;
  }

  /** an action started during render — the settle signal now waits for it */
  beginAction(): void {
    this.ensureArmed();
    this.pending += 1;
    if (this.zeroCheck) {
      clearTimeout(this.zeroCheck);
      this.zeroCheck = null;
    }
  }

  /** call from the retry render that consumed the resolved data — NOT from the promise .then */
  completeAction(): void {
    this.pending -= 1;
    if (this.pending === 0) this.armZeroCheck();
  }

  /** the promise HeadTags throws; first use arms the guard and the no-actions zero-check */
  waitSettled(): Promise<void> {
    this.ensureArmed();
    return this.settledPromise;
  }

  /** guard path: ship the head with whatever was collected (the caller then aborts the body) */
  forceResolve(): void {
    if (this.settled) return;
    this.forced = true;
    this.settle();
  }

  private ensureArmed(): void {
    if (this.armed) return;
    this.armed = true;
    this.guard = setTimeout(() => this.forceResolve(), this.timeoutMs);
    if (this.pending === 0) this.armZeroCheck();
  }

  private armZeroCheck(): void {
    if (this.zeroCheck) clearTimeout(this.zeroCheck);
    this.zeroCheck = setTimeout(() => {
      if (this.pending === 0 && !this.settled) this.settle();
    }, 0);
  }

  private settle(): void {
    this.settled = true;
    if (this.guard) {
      clearTimeout(this.guard);
      this.guard = null;
    }
    if (this.zeroCheck) {
      clearTimeout(this.zeroCheck);
      this.zeroCheck = null;
    }
    this.resolveSettled();
  }
}
