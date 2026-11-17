import { IdentityError } from '../errors/identityError';
import { AccessPassPolicy } from '../access/policy';
import type { IResolvedAccess } from './identityClient';
import type { IIdentityPerson, IIdentityProfile } from '../server/identityService';

interface IKeptProfile {
  readonly person: IIdentityPerson;
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
  readonly currentExpiresAtMs: number;
}

/** Display metadata keeps both original WHO and capability deadlines; cached entries hold data only. */
export class IdentityCallerProfiles {
  private readonly kept = new Map<string, IKeptProfile>();

  constructor(private readonly now: () => number = Date.now, private readonly maxEntries = 512) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) throw new IdentityError('INVALID_CONFIG');
  }

  async read(resolved: IResolvedAccess, load: () => Promise<IIdentityProfile>, options: { readonly fresh?: boolean } = {}): Promise<IIdentityPerson> {
    const { proof, current } = resolved;
    const key = JSON.stringify([proof, current.projectId]);
    const held = this.kept.get(key);
    const time = this.now();
    if (!Number.isSafeInteger(time) || time < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    if (!options.fresh && current.cacheable && held && held.checkedAtMs === current.checkedAtMs
      && held.currentExpiresAtMs === current.expiresAtMs && held.checkedAtMs <= time && held.expiresAtMs > time) return { ...held.person };
    this.kept.delete(key);
    const person = await load();
    if (!person || person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512)
      || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const checked = this.now();
    if (!Number.isSafeInteger(checked) || checked < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
    if (current.cacheable && current.expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const result = { id: person.id, login: person.login, via: person.via };
    const fields = ['cacheable', 'checkedAtMs', 'expiresAtMs'] as const;
    const supplied = fields.some((field) => field in person);
    if (supplied && (!fields.every((field) => Object.hasOwn(person, field)) || typeof person.cacheable !== 'boolean'
      || !Number.isSafeInteger(person.checkedAtMs) || person.checkedAtMs! < 0 || person.checkedAtMs! > checked
      || !Number.isSafeInteger(person.expiresAtMs) || person.expiresAtMs! < person.checkedAtMs!)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (person.cacheable && person.expiresAtMs! <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (current.cacheable && person.cacheable) {
      const expiresAtMs = Math.min(current.expiresAtMs, person.expiresAtMs!, proof.expiresAt * 1000);
      if (this.kept.size >= this.maxEntries) this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(key, { person: { ...result }, checkedAtMs: current.checkedAtMs, currentExpiresAtMs: current.expiresAtMs, expiresAtMs });
    }
    return result;
  }
}
