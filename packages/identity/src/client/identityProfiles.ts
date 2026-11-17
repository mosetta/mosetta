import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import type { IAccessProof } from '../access/model';
import type { IIdentityPerson, IIdentityProfile } from '../server/identityService';

interface IKeptIdentity {
  readonly person: IIdentityPerson;
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/** Bounded WHO data only; every miss uses the current request's loader and original server stamp. */
export class IdentityProfiles {
  private readonly kept = new Map<string, IKeptIdentity>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = 10_000, private readonly maxEntries = 512) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) throw new IdentityError('INVALID_CONFIG');
  }

  private time(): number {
    const time = this.now();
    if (!Number.isSafeInteger(time) || time < 0) throw new IdentityError('INVALID_CONFIG');
    return time;
  }

  async read(proof: IAccessProof, load: () => Promise<IIdentityProfile>, options: { readonly fresh?: boolean } = {}): Promise<IIdentityProfile> {
    const time = this.time();
    if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    const key = JSON.stringify(proof);
    const held = this.kept.get(key);
    if (!options.fresh && this.ttlMs > 0 && held && held.checkedAtMs <= time && held.expiresAtMs > time) return { ...held.person, cacheable: true, checkedAtMs: held.checkedAtMs, expiresAtMs: held.expiresAtMs };
    this.kept.delete(key);
    let value: IIdentityProfile;
    try {
      value = await load();
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const checked = this.time();
    if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const person = { id: value.id, login: value.login, via: value.via };
    if (person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512) || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const fields = ['cacheable', 'checkedAtMs', 'expiresAtMs'] as const;
    const provided = fields.filter((field) => field in value).length;
    // Custom transports without status cannot claim a locally invented positive lifetime.
    if (provided === 0) return person;
    if (provided !== fields.length || !fields.every((field) => Object.hasOwn(value, field))
      || typeof value.cacheable !== 'boolean' || !Number.isSafeInteger(value.checkedAtMs) || value.checkedAtMs! < 0 || value.checkedAtMs! > checked
      || !Number.isSafeInteger(value.expiresAtMs) || value.expiresAtMs! < value.checkedAtMs!) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (value.cacheable && value.expiresAtMs! <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const expiresAtMs = Math.min(value.expiresAtMs!, value.checkedAtMs! + this.ttlMs, proof.expiresAt * 1000);
    if (value.cacheable && this.ttlMs > 0) {
      if (expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (this.kept.size >= this.maxEntries) this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(key, { person: { ...person }, checkedAtMs: value.checkedAtMs!, expiresAtMs });
    }
    return { ...person, cacheable: value.cacheable && this.ttlMs > 0, checkedAtMs: value.checkedAtMs!, expiresAtMs };
  }
}
