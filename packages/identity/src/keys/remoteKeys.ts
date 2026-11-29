import { createRemoteJWKSet, customFetch, errors } from 'jose';
import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import { IdentityValidation } from '../validation';
import type { IAccessVerificationKeys } from '../access/model';

export interface IRemoteAccessKeysConfig {
  readonly url: string;
  readonly ttlMs?: number;
  readonly cooldownMs?: number;
  readonly timeoutMs?: number;
}

/** Public verification keys from a configured endpoint, with bounded refresh on an unknown kid. */
export class RemoteAccessKeys implements IAccessVerificationKeys {
  private readonly resolver: ReturnType<typeof createRemoteJWKSet>;

  private retryAfter = 0;

  private readonly cooldownMs: number;

  constructor(config: IRemoteAccessKeysConfig, fetchImpl: typeof fetch = (input, init) => fetch(input, init), private readonly now: () => number = Date.now) {
    const parsed = RemoteAccessKeys.parseConfig(config);
    this.cooldownMs = parsed.cooldownMs;
    this.resolver = createRemoteJWKSet(parsed.url, {
      cacheMaxAge: parsed.ttlMs, cooldownDuration: parsed.cooldownMs, timeoutDuration: parsed.timeoutMs,
      [customFetch]: (input, init) => this.fetchKeys(fetchImpl, input, init),
    });
  }

  private static parseConfig(config: IRemoteAccessKeysConfig): { readonly url: URL; readonly ttlMs: number; readonly cooldownMs: number; readonly timeoutMs: number } {
    const url = IdentityValidation.parseAllowedUrl(config.url);
    const ttlMs = config.ttlMs ?? 600_000;
    const cooldownMs = config.cooldownMs ?? 30_000;
    const timeoutMs = config.timeoutMs ?? 5000;
    if (!url || !IdentityValidation.isSafeIntInRange(ttlMs, 0, 86_400_000)
      || !IdentityValidation.isSafeIntInRange(cooldownMs, 1, 600_000)
      || !IdentityValidation.isSafeIntInRange(timeoutMs, 1, 60_000)) throw new IdentityError('INVALID_CONFIG');
    return { url, ttlMs, cooldownMs, timeoutMs };
  }

  private async fetchKeys(fetchImpl: typeof fetch, input: string, init: RequestInit): Promise<Response> {
    if (this.now() < this.retryAfter) throw new IdentityError('IDENTITY_UNAVAILABLE');
    try {
      const response = await fetchImpl(input, { ...init, redirect: 'manual' });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      this.retryAfter = 0;
      return response;
    } catch {
      this.retryAfter = this.now() + this.cooldownMs;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async resolve(kid: string): Promise<CryptoKey> {
    if (!AccessPassPolicy.text(kid, 128)) throw new IdentityError('INVALID_PASS');
    try {
      return await this.resolver({ alg: 'ES256', kid });
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey) throw new IdentityError('INVALID_PASS');
      if (error instanceof IdentityError) throw error;
      this.retryAfter = this.now() + this.cooldownMs;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
