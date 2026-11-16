import { createRemoteJWKSet, customFetch, errors } from 'jose';
import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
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
    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const ttlMs = config.ttlMs ?? 600_000;
    const cooldownMs = config.cooldownMs ?? 30_000;
    this.cooldownMs = cooldownMs;
    const timeoutMs = config.timeoutMs ?? 5000;
    if (!AccessPassPolicy.text(config.url, 2048) || url.protocol !== 'https:' && !(url.protocol === 'http:' && local)
      || url.username || url.password || url.search || url.hash
      || !Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 86400_000
      || !Number.isSafeInteger(cooldownMs) || cooldownMs < 1 || cooldownMs > 600_000
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new IdentityError('INVALID_CONFIG');
    this.resolver = createRemoteJWKSet(url, { cacheMaxAge: ttlMs, cooldownDuration: cooldownMs, timeoutDuration: timeoutMs,
      [customFetch]: async (input, init) => {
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
      },
    });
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
