import { IdentityError } from '../errors/identityError';
import type { IIdentityCode, IIdentityCodeBinding, IIdentityCodes } from './model';

/** Temporary-host adapter; production hosts use an authoritative transactional store. */
export class MemoryIdentityCodes implements IIdentityCodes {
  private readonly codes = new Map<string, IIdentityCode>();

  create(code: IIdentityCode): Promise<void> {
    for (const [hash, held] of this.codes) if (held.expiresAt <= code.createdAt) this.codes.delete(hash);
    if (this.codes.has(code.hash)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.codes.set(code.hash, structuredClone(code));
    return Promise.resolve();
  }

  inspect(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null> {
    const code = this.codes.get(hash);
    return Promise.resolve(code && code.expiresAt > now && code.mode === binding.mode && code.clientId === binding.clientId
      && code.redirectUri === binding.redirectUri && code.challenge === binding.challenge ? structuredClone(code) : null);
  }

  consume(hash: string, binding: IIdentityCodeBinding, now: number): Promise<IIdentityCode | null> {
    const code = this.codes.get(hash);
    if (!code || code.expiresAt <= now || code.mode !== binding.mode || code.clientId !== binding.clientId
      || code.redirectUri !== binding.redirectUri || code.challenge !== binding.challenge) return Promise.resolve(null);
    this.codes.delete(hash);
    return Promise.resolve(structuredClone(code));
  }
}
