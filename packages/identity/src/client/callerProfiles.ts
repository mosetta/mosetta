import { IdentityError } from '../errors/identityError';
import { IdentityClock } from '../clock';
import { IdentityValidation } from '../validation';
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
    if (!IdentityValidation.isSafeIntInRange(maxEntries, 1, 10_000)) throw new IdentityError('INVALID_CONFIG');
  }

  private time(): number {
    const time = this.now();
    if (!IdentityValidation.isSafeIntInRange(time, 0)) throw new IdentityError('INVALID_CONFIG');
    return time;
  }

  private static matchesHeld(held: IKeptProfile | undefined, current: IResolvedAccess['current'], time: number): held is IKeptProfile {
    return !!held && held.checkedAtMs === current.checkedAtMs && held.currentExpiresAtMs === current.expiresAtMs
      && held.checkedAtMs <= time && held.expiresAtMs > time;
  }

  async read(resolved: IResolvedAccess, load: () => Promise<IIdentityProfile>, options: { readonly fresh?: boolean } = {}): Promise<IIdentityPerson> {
    const { proof, current } = resolved;
    const key = JSON.stringify([proof, current.projectId]);
    const time = this.time();
    if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    const held = this.kept.get(key);
    if (!options.fresh && current.cacheable && IdentityCallerProfiles.matchesHeld(held, current, time)) return { ...held.person };
    this.kept.delete(key);
    const loaded = await load();
    const result = IdentityValidation.extractPerson(loaded, proof.personId);
    if (!result) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const checked = this.time();
    if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
    if (current.cacheable && current.expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const { stamp, cacheable } = IdentityClock.readProfileStamp(loaded, checked);
    if (current.cacheable && stamp && cacheable) {
      const expiresAtMs = Math.min(current.expiresAtMs, stamp.expiresAtMs, proof.expiresAt * 1000);
      IdentityValidation.evictOldestIfFull(this.kept, this.maxEntries);
      this.kept.set(key, { person: { ...result }, checkedAtMs: current.checkedAtMs, currentExpiresAtMs: current.expiresAtMs, expiresAtMs });
    }
    return result;
  }
}
