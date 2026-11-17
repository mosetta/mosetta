import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import type { IResolvedAccess } from './identityClient';
import type { IIdentityPerson } from '../server/identityService';

interface IKeptProfile {
  readonly person: IIdentityPerson;
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/** Display metadata shares the capability decision's deadline; cached entries hold data only. */
export class IdentityCallerProfiles {
  private readonly kept = new Map<string, IKeptProfile>();

  constructor(private readonly now: () => number = Date.now, private readonly maxEntries = 512) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) throw new IdentityError('INVALID_CONFIG');
  }

  async read(resolved: IResolvedAccess, load: () => Promise<IIdentityPerson>, options: { readonly fresh?: boolean } = {}): Promise<IIdentityPerson> {
    const { proof, current } = resolved;
    const key = JSON.stringify([proof, current.projectId]);
    const held = this.kept.get(key);
    const time = this.now();
    if (!Number.isSafeInteger(time) || time < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    if (!options.fresh && current.cacheable && held && held.checkedAtMs === current.checkedAtMs
      && held.expiresAtMs === current.expiresAtMs && held.checkedAtMs <= time && held.expiresAtMs > time) return { ...held.person };
    this.kept.delete(key);
    const person = await load();
    if (!person || person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512)
      || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    if (current.cacheable && current.expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const result = { id: person.id, login: person.login, via: person.via };
    if (current.cacheable) {
      if (this.kept.size >= this.maxEntries) this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(key, { person: { ...result }, checkedAtMs: current.checkedAtMs, expiresAtMs: current.expiresAtMs });
    }
    return result;
  }
}
