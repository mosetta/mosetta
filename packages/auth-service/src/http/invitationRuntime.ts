import {
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  IdentityError,
  ProjectCataloguePolicy,
} from '@mosetta/identity';
import type { AccessKeyRepository, AccessPassPolicy, IIdentityGrant } from '@mosetta/identity';
import { InvitationAuthority, SqlIdentitySessions, SqlProjectInvitations } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IProjectAuthorizationBinding } from '@mosetta/host-platform';

export interface IInvitationRuntimeConfig {
  readonly db: ISqlDatabase;
  readonly binding: IProjectAuthorizationBinding;
  readonly keys: AccessKeyRepository;
  readonly policy: AccessPassPolicy;
  readonly ttlMs: number;
}

function grantsCoverProject(grants: readonly IIdentityGrant[], projectId: string): boolean {
  return grants.every((grant) => grant.ceiling.some((allowance) => allowance.projectId === projectId));
}

/** Builds a request-scoped invitation authority that rejects uncovered grant ceilings before touching project mutation snapshots. */
export function createInvitationRuntime(config: IInvitationRuntimeConfig, token: string, invitationTtlMs: number): SqlProjectInvitations {
  const verifier = new AccessPassVerifier(config.policy, config.keys);
  const sessions = new SqlIdentitySessions(config.db);
  const identity = new CurrentIdentity(sessions, sessions);
  const current = new CurrentProjectAccess(sessions, sessions, {
    read: async (personId, projectId) => {
      if (!config.binding.mutationSnapshot) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return config.binding.mutationSnapshot(personId, projectId);
    },
  }, Date.now, config.ttlMs);
  const authority = new InvitationAuthority(async (challenge) => {
    const proof = await verifier.verify(token);
    const origin = await identity.read(proof);
    // Reject program/delegated tokens whose ceiling cannot grant anything on the target project before querying project state.
    if (!grantsCoverProject(origin.grants, challenge.projectId)) throw new IdentityError('FORBIDDEN');
    const result = await current.readForMutation(proof, challenge.projectId);
    const row = await config.db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ? AND source_key = ? '
      + 'AND source_generation = ? AND revision = ? AND operations_hash = ?')
      .bind(challenge.projectId, result.catalogue.sourceKey, result.catalogue.sourceGeneration, result.catalogue.revision, result.catalogue.hash)
      .first<{ operations_json: string }>();
    if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return {
      origin,
      ceiling: result.current.may,
      operations: ProjectCataloguePolicy.operations(JSON.parse(row.operations_json)),
      check: {
        proof,
        catalogue: result.catalogue,
        accessRevision: result.current.accessRevision,
        checkedAtMs: result.current.checkedAtMs,
        decisionDeadlineMs: result.current.expiresAtMs,
        sourceDeadlineMs: result.sourceExpiresAtMs,
        cacheable: result.current.cacheable,
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
      },
    };
  });
  return new SqlProjectInvitations(config.db, authority, invitationTtlMs);
}
