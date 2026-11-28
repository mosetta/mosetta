import { IdentityError } from '@mosetta/identity';
import { ResourceAuthorityCodec } from './authorityCodec';
import type { IResourceAuthorityChallenge, IResourceAuthorityCheck, TReadFreshResourceAuthority } from './model';

interface IHandle { readonly owner: ResourceReservationAuthority; readonly challenge: string; readonly check: IResourceAuthorityCheck }
const handles = new WeakMap<object, IHandle>();

/** Construct only in trusted Root code, closing over one already selected original credential. */
export class ResourceReservationAuthority {
  constructor(private readonly readFreshAndAuthorize: TReadFreshResourceAuthority) {}

  async prepare(challenge: IResourceAuthorityChallenge): Promise<object> {
    const snapshot = JSON.stringify(challenge);
    const source = await this.readFreshAndAuthorize(JSON.parse(snapshot) as IResourceAuthorityChallenge, { fresh: true });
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
