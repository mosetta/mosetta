import { IdentityError } from '@mosetta/identity';
import { ResourceAuthorityCodec } from './authorityCodec';
import type { IResourceAuthorityChallenge, IResourceAuthorityCheck, TReadFreshResourceAuthority } from './model';

interface IHandle { readonly owner: ResourceReservationAuthority; readonly challenge: string; readonly check: IResourceAuthorityCheck }
const handles = new WeakMap<object, IHandle>();

/** Construct only in trusted Root code, closing over one already selected original credential. */
export class ResourceReservationAuthority {
  constructor(
    private readonly readFreshAndAuthorize: TReadFreshResourceAuthority,
    private readonly authorizeBatch?: (challenges: readonly IResourceAuthorityChallenge[]) => Promise<IResourceAuthorityCheck>,
  ) {}

  async prepare(challenge: IResourceAuthorityChallenge): Promise<object> {
    const snapshot = JSON.stringify(challenge);
    const source = await this.readFreshAndAuthorize(JSON.parse(snapshot) as IResourceAuthorityChallenge, { fresh: true });
    return this.handle(snapshot, source);
  }

  /** One credential and project snapshot, with a separate one-use handle for every exact challenge. */
  async prepareMany(challenges: readonly IResourceAuthorityChallenge[]): Promise<object[]> {
    if (!challenges.length) return [];
    if (!this.authorizeBatch) return Promise.all(challenges.map((challenge) => this.prepare(challenge)));
    const snapshots = challenges.map((challenge) => JSON.stringify(challenge));
    const check = await this.authorizeBatch(snapshots.map((s) => JSON.parse(s) as IResourceAuthorityChallenge));
    return snapshots.map((s) => this.handle(s, check));
  }

  private handle(snapshot: string, source: IResourceAuthorityCheck): object {
    // Copy the verified metadata explicitly. Extra adapter fields can never persist a raw token.
    const check = ResourceAuthorityCodec.sanitize(source, 'IDENTITY_UNAVAILABLE');
    const handle = Object.freeze({});
    handles.set(handle, { owner: this, challenge: snapshot, check });
    return handle;
  }

  /** Synchronous one-use consumption; a JSON copy or a handle from another authority is invalid. */
  consume(handle: object, challenge: IResourceAuthorityChallenge): IResourceAuthorityCheck {
    const held = handles.get(handle);
    handles.delete(handle);
    if (!held || held.owner !== this || held.challenge !== JSON.stringify(challenge)) throw new IdentityError('INVALID_PASS');
    return held.check;
  }
}
