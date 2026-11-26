import { IdentityError } from '@mosetta/identity';
import type { IAccessProof } from '@mosetta/identity';
import { RESOURCE_SQL_NOW } from '../resources/reserveSql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './sqlSourcePolicies';
import type { IRootSourcePolicySeal } from './sqlSourcePolicies';

/** Constructor data comes only from Root's verified original session and native source binding. */
export interface IPlatformInteractiveActor {
  readonly proof: IAccessProof;
  readonly sourcePolicy: IRootSourcePolicySeal;
}
export type TPlatformIo = <T>(operation: () => Promise<T>) => Promise<T>;

/** Reserved non-project target id for account-level OAuth grants (never collides with UUID project ids). */
export const ACCOUNT_PROJECT_ID = 'platform:account';
/** Account-level permission enabling a root program grant to create sites within the owner's quota. */
export const ACCOUNT_SITE_CREATE_PERMISSION = 'site.create';

export const PLATFORM_INTERACTIVE_GUARD = `EXISTS (SELECT 1 FROM identity_sessions s
  WHERE s.id = ? AND s.person_id = ? AND s.kind = 'session' AND s.grant_id IS NULL
  AND s.revoked_at IS NULL AND s.created_at <= ? AND s.expires_at >= ?
  AND s.expires_at * 1000 > ${RESOURCE_SQL_NOW}) AND ? > ${RESOURCE_SQL_NOW}
  AND ${ROOT_SOURCE_POLICY_GUARD}
  AND EXISTS (SELECT 1 FROM identities WHERE user_id = ? AND subject IS NOT NULL)`;

export function platformInteractiveValues(actor: IPlatformInteractiveActor): readonly unknown[] {
  const { proof } = actor;
  if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
  return [proof.sessionId, proof.personId, proof.issuedAt, proof.expiresAt, proof.expiresAt * 1000,
    ...rootSourceGuardValues('platform', actor.sourcePolicy), proof.personId];
}

export const PLATFORM_SITE_CREATE_GUARD = `(
  (? = 'session' AND EXISTS (SELECT 1 FROM identity_sessions s
    WHERE s.id = ? AND s.person_id = ? AND s.kind = 'session' AND s.grant_id IS NULL
    AND s.revoked_at IS NULL AND s.created_at <= ? AND s.expires_at >= ?
    AND s.expires_at * 1000 > ${RESOURCE_SQL_NOW}))
  OR (? = 'program' AND EXISTS (SELECT 1 FROM identity_sessions s JOIN identity_grants g ON g.id = s.grant_id
    WHERE s.id = ? AND s.person_id = ? AND s.kind = 'program' AND s.grant_id = ?
    AND s.revoked_at IS NULL AND s.created_at <= ? AND s.expires_at >= ?
    AND s.expires_at * 1000 > ${RESOURCE_SQL_NOW}
    AND g.person_id = s.person_id AND g.session_id = s.id AND g.kind = 'program'
    AND g.audience = ? AND g.parent_id IS NULL AND g.parent_token_id IS NULL
    AND g.revoked_at IS NULL AND g.issued_at <= ? AND g.expires_at >= ?
    AND g.expires_at <= s.expires_at AND g.expires_at * 1000 > ${RESOURCE_SQL_NOW}
    AND EXISTS (SELECT 1 FROM json_each(g.ceiling) c
      WHERE json_extract(c.value, '$.projectId') = '${ACCOUNT_PROJECT_ID}'
      AND json_extract(c.value, '$.permission') = '${ACCOUNT_SITE_CREATE_PERMISSION}'
      AND json_extract(c.value, '$.scopeId') = '*')))
) AND ? > ${RESOURCE_SQL_NOW}
  AND ${ROOT_SOURCE_POLICY_GUARD}
  AND EXISTS (SELECT 1 FROM identities WHERE user_id = ? AND subject IS NOT NULL)`;

export function platformSiteCreateValues(actor: IPlatformInteractiveActor): readonly unknown[] {
  const { proof } = actor;
  if (proof.kind !== 'session' && (proof.kind !== 'program' || !proof.grantId)) throw new IdentityError('FORBIDDEN');
  return [
    proof.kind, proof.sessionId, proof.personId, proof.issuedAt, proof.expiresAt,
    proof.kind, proof.sessionId, proof.personId, proof.grantId ?? '', proof.issuedAt, proof.expiresAt,
    proof.audience, proof.issuedAt, proof.expiresAt,
    proof.expiresAt * 1000,
    ...rootSourceGuardValues('platform', actor.sourcePolicy),
    proof.personId,
  ];
}
