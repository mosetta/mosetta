import { AccessPassIssuer, AccessPassVerifier } from '../access/accessPass';
import { AccessPassPolicy, identityNow } from '../access/policy';
import { AccessKeyRepository } from '../keys/accessKeys';
import { CurrentIdentity } from '../authorization/currentIdentity';
import { AccessPolicy, ProjectAllowances } from '../authorization/policy';
import { GrantCeilings } from './ceilings';
import { IdentityError } from '../errors/identityError';
import { IdentitySecrets } from '../secrets/identitySecrets';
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
  constructor(
    private readonly policy: AccessPassPolicy,
    private readonly keys: AccessKeyRepository,
    private readonly verifier: AccessPassVerifier,
    private readonly identity: CurrentIdentity,
    private readonly current: ICurrentProjectAccessReader,
    private readonly projects: IProjectAuthorizationSource,
    private readonly grants: IIdentityGrants,
    private readonly now: TIdentityClock = identityNow,
  ) {}

  private static selections(input: IIdentityDelegationRequest): readonly IIdentityDelegationProject[] {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['via', 'projects'].includes(key)) || !AccessPassPolicy.text(input.via)
      || !Array.isArray(input.projects) || !input.projects.length || input.projects.length > 128) throw new IdentityError('INVALID_REQUEST');
    const seen = new Set<string>();
    const selected: IIdentityDelegationProject[] = [];
    for (const value of input.projects as unknown[]) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_REQUEST');
      const project = value as Record<string, unknown>;
      if (Object.keys(project).some((key) => !['projectId', 'scopeIds', 'permissions'].includes(key))
        || !ProjectAllowances.isId(project.projectId) || seen.has(project.projectId)
        || project.scopeIds !== undefined && (!Array.isArray(project.scopeIds) || project.scopeIds.length > 4096
          || !project.scopeIds.every(ProjectAllowances.isId) || new Set(project.scopeIds).size !== project.scopeIds.length)
        || project.permissions !== undefined && (!Array.isArray(project.permissions) || project.permissions.length > 4096
          || !project.permissions.every((one: unknown) => ProjectAllowances.isPermission(one) && one !== '*')
          || new Set(project.permissions).size !== project.permissions.length)) throw new IdentityError('INVALID_REQUEST');
      seen.add(project.projectId);
      selected.push({ projectId: project.projectId,
        ...(project.scopeIds === undefined ? {} : { scopeIds: [...project.scopeIds] }),
        ...(project.permissions === undefined ? {} : { permissions: [...project.permissions as string[]] }) });
    }
    return selected;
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
