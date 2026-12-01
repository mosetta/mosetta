// Layer 1 VPS isolate circuit breaker invariants:
// - Tracks per-site `546` supervisor kills (CPU/memory/wall-time aborts) in a sliding window and
//   short-circuits abusive isolates with HTTP `503` + `retry-after` during cooldown.
// - Stateless across nodes by design (no Durable Objects): each VPS node protects its own LRU
//   isolate pool from noisy-neighbor thrashing independently.
export interface IIsolateCircuitBreakerOptions {
  readonly threshold: number;
  readonly windowMs: number;
  readonly cooldownMs: number;
  readonly now: () => number;
}

interface ICircuitState {
  kills: number[];
  openUntil: number;
}

/**
 * Per-site circuit breaker isolating noisy neighbor isolates after repeated
 * `546` supervisor kills within a sliding window.
 */
export class IsolateCircuitBreaker {
  private readonly threshold: number;

  private readonly windowMs: number;

  private readonly cooldownMs: number;

  private readonly now: () => number;

  private readonly circuits = new Map<string, ICircuitState>();

  constructor(options: IIsolateCircuitBreakerOptions) {
    this.threshold = Math.max(1, options.threshold);
    this.windowMs = Math.max(1_000, options.windowMs);
    this.cooldownMs = Math.max(1_000, options.cooldownMs);
    this.now = options.now;
  }

  /** Returns a `503` response with `retry-after` when the site circuit is open, or `null` when closed. */
  check(siteKey: string): Response | null {
    const state = this.circuits.get(siteKey);
    if (!state) return null;
    const at = this.now();
    if (state.openUntil > at) {
      const retryAfterSeconds = Math.max(1, Math.ceil((state.openUntil - at) / 1000));
      return new Response(
        'mosetta vps: isolate temporarily paused after repeated supervisor kills',
        {
          status: 503,
          headers: {
            'retry-after': String(retryAfterSeconds),
            'cache-control': 'no-store',
          },
        },
      );
    }
    return null;
  }

  /** Records a supervisor kill for `siteKey` and opens the circuit when the threshold is reached. */
  recordKill(siteKey: string): void {
    const at = this.now();
    const cutoff = at - this.windowMs;
    const state = this.circuits.get(siteKey) ?? { kills: [], openUntil: 0 };
    state.kills = state.kills.filter((ts) => ts > cutoff);
    state.kills.push(at);
    if (state.kills.length >= this.threshold) {
      state.openUntil = at + this.cooldownMs;
      state.kills = [];
    }
    this.circuits.set(siteKey, state);
  }
}
