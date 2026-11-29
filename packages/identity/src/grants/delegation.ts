import { AccessPassIssuer, AccessPassVerifier } from '../access/accessPass';
import { AccessPassPolicy } from '../access/policy';
import { AccessKeyRepository } from '../keys/accessKeys';
import { CurrentIdentity } from '../authorization/currentIdentity';
import { AccessPolicy, ProjectAllowances } from '../authorization/policy';
import { GrantCeilings } from './ceilings';
import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
import { IdentityValidation } from '../validation';
import type { TIdentityClock } from '../access/model';
import type { ICurrentProjectAccessReader, IProjectAuthorizationSource } from '../authorization/currentModel';
import type { IProjectAllowance } from '../authorization/policy';
import type { IIdentityGrants } from './model';

export interface IIdentityDelegationProject {
  readonly projectId: string;
  /** Absent selects the caller's current known scopes; an empty list selects project operations only. */
  readonly scopeIds?: readonly string[];
  readonly permissions?: readonly string[];
}

export interface IIdentityDelegationRequest {
  /** A trusted server's configured name, never a client-supplied forwarding header. */
  readonly via: string;
  readonly projects: readonly IIdentityDelegationProject[];
}

export interface IIdentityDelegatedAccess {
  readonly accessToken: string;
  readonly expiresAt: number;
}

export interface IIdentityDelegationTransport {
  delegate(token: string, request: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

/** Optional private narrowing within an installation; ordinary trusted API calls keep their shared pass. */
export class IdentityDelegation {
  private readonly policy: AccessPassPolicy;

  private readonly keys: AccessKeyRepository;

  private readonly verifier: AccessPassVerifier;

  private readonly identity: CurrentIdentity;

  private readonly current: ICurrentProjectAccessReader;

  private readonly projects: IProjectAuthorizationSource;

  private readonly grants: IIdentityGrants;

  private readonly now: TIdentityClock;

  constructor(
    ...args: [
      policy: AccessPassPolicy,
      keys: AccessKeyRepository,
      verifier: AccessPassVerifier,
      identity: CurrentIdentity,
      current: ICurrentProjectAccessReader,
      projects: IProjectAuthorizationSource,
      grants: IIdentityGrants,
      now?: TIdentityClock,
    ]
  ) {
    const [policy, keys, verifier, identity, current, projects, grants, now = AccessPassPolicy.now] = args;
    this.policy = policy;
    this.keys = keys;
    this.verifier = verifier;
    this.identity = identity;
    this.current = current;
    this.projects = projects;
    this.grants = grants;
    this.now = now;
  }

  private static isUniqueList<T extends string>(value: unknown, check: (one: unknown) => one is T): value is readonly T[] {
    return Array.isArray(value) && value.length <= 4096 && value.every(check) && new Set(value).size === value.length;
  }

  private static isConcretePermission(one: unknown): one is string {
    return ProjectAllowances.isPermission(one) && one !== '*';
  }

  private static parseProject(value: unknown, seen: Set<string>): IIdentityDelegationProject {
    if (!IdentityValidation.isPlainObject(value) || !IdentityValidation.hasOnlyKeys(value, ['projectId', 'scopeIds', 'permissions'])) {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (!ProjectAllowances.isId(value.projectId) || seen.has(value.projectId)) throw new IdentityError('INVALID_REQUEST');
    if (value.scopeIds !== undefined && !IdentityDelegation.isUniqueList(value.scopeIds, ProjectAllowances.isId)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (value.permissions !== undefined && !IdentityDelegation.isUniqueList(value.permissions, IdentityDelegation.isConcretePermission)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    seen.add(value.projectId);
    return {
      projectId: value.projectId,
      ...(value.scopeIds === undefined ? {} : { scopeIds: [...value.scopeIds] }),
      ...(value.permissions === undefined ? {} : { permissions: [...value.permissions] }),
    };
  }

  private static selections(input: IIdentityDelegationRequest): readonly IIdentityDelegationProject[] {
    if (!IdentityValidation.isPlainObject(input) || !IdentityValidation.hasOnlyKeys(input, ['via', 'projects'])
      || !AccessPassPolicy.text(input.via) || !Array.isArray(input.projects) || !input.projects.length || input.projects.length > 128) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const seen = new Set<string>();
    return (input.projects as unknown[]).map((value) => IdentityDelegation.parseProject(value, seen));
  }

  async issue(token: string, input: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess> {
    const selected = IdentityDelegation.selections(input);
    const via = input.via;
    const parent = await this.verifier.verify(token);
    if (parent.via.length >= 8) throw new IdentityError('FORBIDDEN');
    const initial = await this.identity.read(parent);
    const may: IProjectAllowance[] = [];
    for (const project of selected) {
      const catalogue = await this.projects.read(parent.personId, project.projectId, true);
      const current = await this.current.read(parent, project.projectId, { fresh: true });
      if (catalogue.projectId !== project.projectId) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const scopes = project.scopeIds ?? current.scopeIds;
      const known = new Set(catalogue.operations.map((operation) => operation.name));
      if (scopes.some((scope) => !current.scopeIds.includes(scope) || !catalogue.scopeIds.includes(scope))
        || project.permissions?.some((permission) => !known.has(permission))) throw new IdentityError('INVALID_REQUEST');
      const snapshot = new AccessPolicy(project.projectId, scopes).snapshot(current, catalogue.operations);
      may.push(...snapshot.filter((one) => project.permissions === undefined || project.permissions.includes(one.permission)));
    }
    const ceiling = GrantCeilings.parse(ProjectAllowances.unique(may));
    if (!ceiling?.length) throw new IdentityError('FORBIDDEN');
    const status = await this.identity.read(parent);
    const now = this.now();
    const expiresAt = Math.min(now + this.policy.ttlSeconds, parent.expiresAt, initial.session.expiresAt, status.session.expiresAt);
    if (!Number.isSafeInteger(now) || expiresAt <= now) throw new IdentityError('INVALID_PASS');
    const id = IdentitySecrets.random();
    await this.grants.createGrant({ id, personId: parent.personId, sessionId: parent.sessionId, kind: 'delegated', audience: this.policy.audience,
      ceiling, issuedAt: now, expiresAt, revokedAt: null, parentTokenId: parent.tokenId, ...(parent.grantId ? { parentId: parent.grantId } : {}) });
    const accessToken = await new AccessPassIssuer(this.policy, this.keys, () => now).issue({ personId: parent.personId,
      sessionId: parent.sessionId, kind: 'delegated', grantId: id, sessionExpiresAt: status.session.expiresAt, parent, via: [via] });
    return { accessToken, expiresAt };
  }
}
