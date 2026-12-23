import { RefreshWindow } from '../refreshWindow';
import { IdentityError } from '../errors/identityError';
import { IdentityClock } from '../clock';
import { IdentityValidation } from '../validation';
import type { IAccessProof } from '../access/model';
import type { IIdentityPerson, IIdentityProfile } from '../server/identityService';

interface IKeptIdentity {
  readonly person: IIdentityPerson;
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
}

/** Bounded WHO data only; every miss uses the current request's loader and original server stamp. */
export class IdentityProfiles {
  private readonly refreshes = new RefreshWindow();

  private readonly kept = new Map<string, IKeptIdentity>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = 10_000, private readonly maxEntries = 512) {
    if (!IdentityValidation.isSafeIntInRange(ttlMs, 0) || !IdentityValidation.isSafeIntInRange(maxEntries, 1, 10_000)) {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  private time(): number {
    const time = this.now();
    if (!IdentityValidation.isSafeIntInRange(time, 0)) throw new IdentityError('INVALID_CONFIG');
    return time;
  }

  private async fetchProfile(load: () => Promise<IIdentityProfile>): Promise<IIdentityProfile> {
    try {
      return await load();
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(proof: IAccessProof, load: () => Promise<IIdentityProfile>, options: { readonly fresh?: boolean } = {}): Promise<IIdentityProfile> {
    let time = this.time();
    if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    const key = JSON.stringify(proof);
    const fresh = options.fresh === true || this.ttlMs === 0;
    const wait = !fresh && this.refreshes.wait(key);
    if (wait) {
      await wait;
      time = this.time();
      if (proof.expiresAt * 1000 <= time) throw new IdentityError('INVALID_PASS');
    }
    const held = this.kept.get(key);
    if (!options.fresh && this.ttlMs > 0 && held && held.checkedAtMs <= time && held.expiresAtMs > time) {
      return { ...held.person, cacheable: true, checkedAtMs: held.checkedAtMs, expiresAtMs: held.expiresAtMs };
    }
    this.kept.delete(key);
    return this.refreshes.load(key, fresh, async publishable => {
      const value = await this.fetchProfile(load);
      const checked = this.time();
      if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
      const person = IdentityValidation.extractPerson(value, proof.personId);
      if (!person) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const { stamp, cacheable } = IdentityClock.readProfileStamp(value, checked);
      // Custom transports without status cannot claim a locally invented positive lifetime.
      if (!stamp) return person;
      const expiresAtMs = Math.min(stamp.expiresAtMs, stamp.checkedAtMs + this.ttlMs, proof.expiresAt * 1000);
      if (cacheable && this.ttlMs > 0) {
        if (expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
        if (publishable()) {
          IdentityValidation.evictOldestIfFull(this.kept, this.maxEntries);
          this.kept.set(key, { person: { ...person }, checkedAtMs: stamp.checkedAtMs, expiresAtMs });
        }
      }
      return { ...person, cacheable: cacheable && this.ttlMs > 0, checkedAtMs: stamp.checkedAtMs, expiresAtMs };
    });
  }
}
