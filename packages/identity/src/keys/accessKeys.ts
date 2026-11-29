import { importJWK } from 'jose';
import type { JWK } from 'jose';
import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import { IdentityValidation } from '../validation';
import type { IAccessVerificationKeys, IPublicAccessKey } from '../access/model';

interface IStoredKey extends IPublicAccessKey { readonly d?: string }

/** An issuer's configured key set, with a public projection that cannot expose signing material. */
export class AccessKeyRepository implements IAccessVerificationKeys {
  readonly #keys = new Map<string, IStoredKey>();

  readonly #verification = new Map<string, CryptoKey>();

  #signing: CryptoKey | null = null;

  constructor(value: unknown, private readonly activeKid?: string) {
    const keys = (value as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys) || !keys.length || keys.length > 16) throw new IdentityError('INVALID_CONFIG');
    for (const entry of keys as unknown[]) {
      const parsed = AccessKeyRepository.parseKey(entry);
      if (this.#keys.has(parsed.kid)) throw new IdentityError('INVALID_CONFIG');
      this.#keys.set(parsed.kid, parsed);
    }
    if (activeKid !== undefined && (!AccessPassPolicy.text(activeKid, 128) || !this.#keys.get(activeKid)?.d)) throw new IdentityError('INVALID_CONFIG');
  }

  private static isValidCurveKey(key: JWK): boolean {
    return key.kty === 'EC' && key.crv === 'P-256' && typeof key.x === 'string' && !!key.x && typeof key.y === 'string' && !!key.y;
  }

  private static parseKey(entry: unknown): IStoredKey {
    if (!IdentityValidation.isPlainObject(entry)) throw new IdentityError('INVALID_CONFIG');
    const key = entry as JWK;
    const validMeta = (key.alg === undefined || key.alg === 'ES256') && (key.use === undefined || key.use === 'sig');
    const validPrivate = key.d === undefined || (typeof key.d === 'string' && !!key.d);
    if (!AccessPassPolicy.text(key.kid, 128) || !AccessKeyRepository.isValidCurveKey(key) || !validMeta || !validPrivate) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return { kid: key.kid, kty: 'EC', crv: 'P-256', x: key.x!, y: key.y!, alg: 'ES256', use: 'sig', ...(key.d ? { d: key.d } : {}) };
  }

  jwks(): { readonly keys: readonly IPublicAccessKey[] } {
    return { keys: [...this.#keys.values()].map(({ d: _private, ...publicKey }) => publicKey) };
  }

  async resolve(kid: string): Promise<CryptoKey> {
    const stored = this.#keys.get(kid);
    if (!stored) throw new IdentityError('INVALID_PASS');
    const held = this.#verification.get(kid);
    if (held) return held;
    const { d: _private, ...publicKey } = stored;
    try {
      const key = await importJWK(publicKey, 'ES256');
      this.#verification.set(kid, key);
      return key;
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  async signingKey(): Promise<{ kid: string; key: CryptoKey }> {
    const stored = this.activeKid === undefined ? undefined : this.#keys.get(this.activeKid);
    if (!stored?.d) throw new IdentityError('INVALID_CONFIG');
    if (!this.#signing) {
      try {
        this.#signing = await importJWK(stored, 'ES256');
      } catch {
        throw new IdentityError('INVALID_CONFIG');
      }
    }
    return { kid: stored.kid, key: this.#signing };
  }
}
