import { AccessPassVerifier } from '../access/accessPass';
import { CurrentProjectAccessCache } from '../authorization/currentCache';
import { IdentityProfiles } from './identityProfiles';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess } from '../authorization/currentModel';
import type { IIdentityPerson, IIdentityProfile } from '../server/identityService';

export interface IIdentityTransport {
  current(token: string, projectId: string, options: { readonly fresh: boolean }): Promise<ICurrentProjectAccess>;
  profile(token: string): Promise<IIdentityProfile>;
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
  private readonly verifier: AccessPassVerifier;

  private readonly transport: IIdentityTransport;

  private readonly cache: CurrentProjectAccessCache;

  private readonly profiles: IdentityProfiles;

  constructor(
    ...args: [
      verifier: AccessPassVerifier,
      transport: IIdentityTransport,
      cache?: CurrentProjectAccessCache,
      profiles?: IdentityProfiles,
    ]
  ) {
    const [verifier, transport, cache = new CurrentProjectAccessCache(null), profiles = new IdentityProfiles()] = args;
    this.verifier = verifier;
    this.transport = transport;
    this.cache = cache;
    this.profiles = profiles;
  }

  async resolve(token: string, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<IResolvedAccess> {
    const proof = await this.verifier.verify(token);
    const current = await this.cache.readUsing(proof, projectId, {
      read: (_proof, project, query = {}) => this.transport.current(token, project, { fresh: query.fresh === true }),
    }, options);
    return { proof, current };
  }

  private async identified(token: string, options: { readonly fresh?: boolean }) {
    const proof = await this.verifier.verify(token);
    const profile = await this.profiles.read(proof, () => this.transport.profile(token), options);
    return { proof, profile };
  }

  async identity(token: string): Promise<IIdentityPersonAccess> {
    return this.cachedIdentity(token, { fresh: true });
  }

  /** WHO only. Personal/interactive callers keep the fresh identity() path. */
  async cachedIdentity(token: string, options: { readonly fresh?: boolean } = {}): Promise<IIdentityPersonAccess> {
    const { proof, profile } = await this.identified(token, options);
    return { proof, person: { id: profile.id, login: profile.login, via: profile.via } };
  }

  /** Carries the original bounded WHO stamp to a capability-bound display cache. */
  async cachedProfile(token: string, options: { readonly fresh?: boolean } = {}): Promise<IIdentityProfile> {
    return (await this.identified(token, options)).profile;
  }

  async profile(token: string): Promise<IIdentityPerson> {
    return (await this.identity(token)).person;
  }
}
