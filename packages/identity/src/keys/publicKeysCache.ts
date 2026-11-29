import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import { AccessKeyRepository } from './accessKeys';
import type { IAccessVerificationKeys } from '../access/model';

/** Bounded public key data only. Every cache miss uses the current request's transport. */
export class PublicAccessKeysCache {
  private held: { readonly keys: AccessKeyRepository; readonly checkedAt: number; readonly expiresAt: number } | null = null;

  private loading: { readonly until: number } | null = null;

  private waiters = 0;

  private nextAttempt = 0;

  private retryAfter = 0;

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = 600_000, private readonly cooldownMs = 30_000) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 86_400_000
      || !Number.isSafeInteger(cooldownMs) || cooldownMs < 1 || cooldownMs > 600_000) throw new IdentityError('INVALID_CONFIG');
  }

  /** The returned resolver belongs to one request; neither it nor read is retained in this cache. */
  using(read: () => Promise<unknown>): IAccessVerificationKeys {
    return { resolve: (kid) => this.resolve(kid, read) };
  }

  private static publicKeys(value: unknown): AccessKeyRepository {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const entries = (value as { keys?: unknown }).keys;
    if (!Array.isArray(entries) || entries.some((entry: unknown) => !entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.hasOwn(entry, 'd'))) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return new AccessKeyRepository({ keys: entries });
  }

  private async load(read: () => Promise<unknown>, started: number): Promise<AccessKeyRepository> {
    // Mark the attempt before I/O so unknown-kid traffic cannot start unlimited refreshes.
    this.nextAttempt = started + this.cooldownMs;
    const loading = { until: this.nextAttempt };
    this.loading = loading;
    try {
      const keys = PublicAccessKeysCache.publicKeys(await read());
      const checkedAt = started;
      if (!this.held || this.held.checkedAt <= checkedAt) this.held = { keys, checkedAt, expiresAt: checkedAt + this.ttlMs };
      this.retryAfter = 0;
      return keys;
    } catch {
      this.retryAfter = this.now() + this.cooldownMs;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    } finally {
      if (this.loading === loading) this.loading = null;
    }
  }

  private validHeld(checked: number): AccessKeyRepository | null {
    const held = this.held;
    return held && held.checkedAt <= checked && held.expiresAt > checked ? held.keys : null;
  }

  private async waitInFlight(waitUntil: number, state: { waiting: boolean }): Promise<void> {
    if (!state.waiting) {
      if (this.waiters >= 256) throw new IdentityError('IDENTITY_UNAVAILABLE');
      this.waiters++;
      state.waiting = true;
    }
    const remaining = waitUntil - Date.now();
    if (remaining <= 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // The timer belongs to this request. Only completed public data crosses requests.
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)));
  }

  private checkCacheOrCooldown(kid: string, checked: number): AccessKeyRepository | 'load' | 'wait' {
    const valid = this.validHeld(checked);
    if (valid && valid.jwks().keys.some((key) => key.kid === kid)) return valid;
    if (checked < this.retryAfter) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (valid && checked < this.nextAttempt) throw new IdentityError('INVALID_PASS');
    if (this.loading && this.loading.until > checked) return 'wait';
    if (!valid) this.held = null;
    return 'load';
  }

  private async resolve(kid: string, read: () => Promise<unknown>): Promise<CryptoKey> {
    if (!AccessPassPolicy.text(kid, 128)) throw new IdentityError('INVALID_PASS');
    const started = this.now();
    if (!Number.isSafeInteger(started) || started < 0) throw new IdentityError('INVALID_CONFIG');
    const waitUntil = Date.now() + this.cooldownMs;
    const state = { waiting: false };
    try {
      while (true) {
        const decision = this.checkCacheOrCooldown(kid, this.now());
        if (decision === 'wait') {
          await this.waitInFlight(waitUntil, state);
          continue;
        }
        if (decision !== 'load') return this.key(decision, kid);
        if (state.waiting && Date.now() >= waitUntil) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const loaded = await this.load(read, started);
        if (this.ttlMs > 0 && started + this.ttlMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return this.key(loaded, kid);
      }
    } finally {
      if (state.waiting) this.waiters--;
    }
  }

  private async key(keys: AccessKeyRepository, kid: string): Promise<CryptoKey> {
    try {
      return await keys.resolve(kid);
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'INVALID_PASS') throw error;
      this.held = null;
      this.retryAfter = this.now() + this.cooldownMs;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
