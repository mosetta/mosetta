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
