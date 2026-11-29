import { MAX_CLOCK_SKEW_MS } from '../clock';
import { IdentityValidation } from '../validation';
import type { IAccessProof } from '../access/model';

export type TIdentityVerifiedUse = (proof: IAccessProof, checkedAtMs: number) => Promise<void>;

/** Bounded data only. A callback is used now, never retained with its request/SQL transport. */
export class IdentityActivitySamples {
  private readonly next = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly intervalMs = 60_000, private readonly max = 4096) {}

  async observe(proof: IAccessProof, checkedAtMs: number, write: () => Promise<void>): Promise<void> {
    const time = this.now();
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(checkedAtMs) || checkedAtMs < 0 || checkedAtMs > time + MAX_CLOCK_SKEW_MS) return;
    const key = JSON.stringify([proof.issuer, proof.audience, proof.personId, proof.sessionId]);
    if ((this.next.get(key) ?? 0) > time) return;
    this.next.delete(key);
    IdentityValidation.evictOldestIfFull(this.next, this.max);
    this.next.set(key, time + this.intervalMs);
    try {
      await write();
    } catch {
      // safe: activity is sampled observability, never an authorization or retry/TTL mechanism
    }
  }
}
