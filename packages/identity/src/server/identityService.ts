import { AccessKeyRepository } from '../keys/accessKeys';
import { AccessPassVerifier } from '../access/accessPass';
import { CurrentIdentity } from '../authorization/currentIdentity';
import { IdentitySessionManager } from '../sessions/sessionManager';
import { IdentityError } from '../errors/identityError';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from '../authorization/currentModel';
import type { IIdentityTokens } from '../sessions/model';
import { AccessPassPolicy } from '../access/policy';

export interface IIdentityPerson {
  readonly id: string;
  readonly login: string;
  readonly via: string;
}

export interface IIdentityDirectory {
  person(id: string): Promise<IIdentityPerson | null>;
}

/** Shared identity service. All status requests verify the bearer here as well as at the host. */
export class IdentityService {
  constructor(
    private readonly keys: AccessKeyRepository,
    private readonly verifier: AccessPassVerifier,
    private readonly identity: CurrentIdentity,
    private readonly capabilities: ICurrentProjectAccessReader,
    private readonly sessions: IdentitySessionManager,
    private readonly directory: IIdentityDirectory,
  ) {}

  private static async available<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  jwks() {
    return this.keys.jwks();
  }

  async current(token: string, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    return IdentityService.available(async () => {
      const proof = await this.verifier.verify(token);
      return this.capabilities.read(proof, projectId, options);
    });
  }

  async profile(token: string): Promise<IIdentityPerson> {
    return IdentityService.available(async () => {
      const proof = await this.verifier.verify(token);
      await this.identity.read(proof);
      const person = await this.directory.person(proof.personId);
      if (!person || person.id !== proof.personId || !AccessPassPolicy.text(person.login, 512) || !AccessPassPolicy.text(person.via, 2048)) throw new IdentityError('INVALID_PASS');
      return { id: person.id, login: person.login, via: person.via };
    });
  }

  /** Trusted server transport only; browser and public OAuth flows choose their own delivery. */
  refresh(token: string): Promise<IIdentityTokens> {
    return IdentityService.available(() => this.sessions.refresh(token));
  }
}
