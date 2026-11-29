import type { TIdentityVerifiedUse } from '../account/activity';
import type { IPublicAccessKey } from '../access/model';
import { AccessKeyRepository } from '../keys/accessKeys';
import { AccessPassVerifier } from '../access/accessPass';
import { CurrentIdentity } from '../authorization/currentIdentity';
import { IdentitySessionManager } from '../sessions/sessionManager';
import { IdentityError } from '../errors/identityError';
import { IdentityValidation } from '../validation';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from '../authorization/currentModel';
import type { IIdentityTokens } from '../sessions/model';

export interface IIdentityPerson {
  readonly id: string;
  readonly login: string;
  readonly via: string;
}

/** Flat display metadata; complete timing fields are required before a client may retain it. */
export interface IIdentityProfile extends IIdentityPerson {
  readonly cacheable?: boolean;
  readonly checkedAtMs?: number;
  readonly expiresAtMs?: number;
}

export interface IIdentityDirectory {
  person(id: string): Promise<IIdentityPerson | null>;
}

/** Shared identity service. All status requests verify the bearer here as well as at the host. */
export class IdentityService {
  private readonly keys: AccessKeyRepository;

  private readonly verifier: AccessPassVerifier;

  private readonly identity: CurrentIdentity;

  private readonly capabilities: ICurrentProjectAccessReader;

  private readonly sessions: IdentitySessionManager;

  private readonly directory: IIdentityDirectory;

  private readonly profileTtlMs: number;

  private readonly now: () => number;

  private readonly observed?: TIdentityVerifiedUse;

  constructor(
    ...args: [
      keys: AccessKeyRepository,
      verifier: AccessPassVerifier,
      identity: CurrentIdentity,
      capabilities: ICurrentProjectAccessReader,
      sessions: IdentitySessionManager,
      directory: IIdentityDirectory,
      profileTtlMs?: number,
      now?: () => number,
      observed?: TIdentityVerifiedUse,
    ]
  ) {
    const [keys, verifier, identity, capabilities, sessions, directory, profileTtlMs = 10_000, now = Date.now, observed] = args;
    this.keys = keys;
    this.verifier = verifier;
    this.identity = identity;
    this.capabilities = capabilities;
    this.sessions = sessions;
    this.directory = directory;
    this.profileTtlMs = profileTtlMs;
    this.now = now;
    this.observed = observed;
    if (!Number.isSafeInteger(profileTtlMs) || profileTtlMs < 0) throw new IdentityError('INVALID_CONFIG');
  }

  private static async available<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private verifyProfileWindow(credentialEnd: number, expiresAtMs: number, minTime: number): void {
    const completed = this.now();
    if (!Number.isSafeInteger(completed) || completed < minTime) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (credentialEnd <= completed) throw new IdentityError('INVALID_PASS');
    if (this.profileTtlMs > 0 && expiresAtMs <= completed) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  jwks(): { readonly keys: readonly IPublicAccessKey[] } {
    return this.keys.jwks();
  }

  async current(token: string, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    return IdentityService.available(async () => {
      const proof = await this.verifier.verify(token);
      return this.capabilities.read(proof, projectId, options);
    });
  }

  private async loadProfile(token: string): Promise<IIdentityProfile> {
    const proof = await this.verifier.verify(token);
    const status = await this.identity.read(proof);
    const person = IdentityValidation.extractPerson(await this.directory.person(proof.personId), proof.personId);
    if (!person) throw new IdentityError('INVALID_PASS');
    const time = this.now();
    if (!Number.isSafeInteger(time) || time < status.checkedAtMs) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const credentialEnd = Math.min(proof.expiresAt, status.session.expiresAt, ...status.grants.map((grant) => grant.expiresAt)) * 1000;
    if (credentialEnd <= time) throw new IdentityError('INVALID_PASS');
    const expiresAtMs = Math.min(status.checkedAtMs + this.profileTtlMs, credentialEnd);
    if (!Number.isSafeInteger(expiresAtMs) || (this.profileTtlMs > 0 && expiresAtMs <= time)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    await this.observed?.(proof, status.checkedAtMs);
    this.verifyProfileWindow(credentialEnd, expiresAtMs, time);
    return { ...person, cacheable: this.profileTtlMs > 0, checkedAtMs: status.checkedAtMs, expiresAtMs };
  }

  async profile(token: string): Promise<IIdentityProfile> {
    return IdentityService.available(() => this.loadProfile(token));
  }

  /** Trusted server transport only; browser and public OAuth flows choose their own delivery. */
  refresh(token: string): Promise<IIdentityTokens> {
    return IdentityService.available(() => this.sessions.refresh(token));
  }
}
