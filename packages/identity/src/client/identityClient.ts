import { AccessPassVerifier } from '../access/accessPass';
import { CurrentProjectAccessCache } from '../authorization/currentCache';
import { AccessPassPolicy } from '../access/policy';
import { IdentityError } from '../errors/identityError';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess } from '../authorization/currentModel';
import type { IIdentityPerson } from '../server/identityService';

export interface IIdentityTransport {
  current(token: string, projectId: string, options: { readonly fresh: boolean }): Promise<ICurrentProjectAccess>;
  profile(token: string): Promise<IIdentityPerson>;
}

export interface IResolvedAccess {
  readonly proof: IAccessProof;
  readonly current: ICurrentProjectAccess;
}

export interface IIdentityPersonAccess {
  readonly proof: IAccessProof;
  readonly person: IIdentityPerson;
}

/** Verifies locally on every call; neither its cache nor its result retains the raw bearer. */
export class IdentityClient {
  constructor(
    private readonly verifier: AccessPassVerifier,
    private readonly transport: IIdentityTransport,
    private readonly cache = new CurrentProjectAccessCache(null),
  ) {}

  async resolve(token: string, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<IResolvedAccess> {
    const proof = await this.verifier.verify(token);
    const current = await this.cache.readUsing(proof, projectId, {
      read: (_proof, project, query = {}) => this.transport.current(token, project, { fresh: query.fresh === true }),
    }, options);
    return { proof, current };
  }

  async identity(token: string): Promise<IIdentityPersonAccess> {
    const proof = await this.verifier.verify(token);
    const person = await this.transport.profile(token);
    if (!person || typeof person !== 'object' || person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512) || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { proof, person: { id: person.id, login: person.login, via: person.via } };
  }

  async profile(token: string): Promise<IIdentityPerson> {
    return (await this.identity(token)).person;
  }
}
