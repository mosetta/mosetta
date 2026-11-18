import { IdentityError } from '../errors/identityError';
import { AccessPolicy } from './policy';
import { CurrentIdentity } from './currentIdentity';
import { CurrentProjectAccess } from './currentAccess';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrant } from '../grants/model';
import type { IIdentitySession } from '../sessions/model';
import type { IProjectAllowance } from './policy';
import type { ICurrentIdentity } from './currentIdentity';

export interface IIdentityAncestorWitness {
  readonly issuer: string;
  readonly audience: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly rootKind: IIdentitySession['kind'];
  readonly rootGrantId: string | null;
  readonly ancestorTokenId: string;
}
/** Sealed by Root and stored privately. Never accepted as a request body or bearer substitute. */
export interface IIdentityContinuation {
  readonly projectId: string;
  readonly proof: IAccessProof;
  readonly session: Pick<IIdentitySession, 'id' | 'personId' | 'kind' | 'grantId' | 'createdAt' | 'expiresAt'>;
  readonly grants: readonly IIdentityGrant[];
  readonly witness: IIdentityAncestorWitness;
  readonly floor: readonly IProjectAllowance[];
  readonly expiresAtMs: number;
}

/** Private continuation checks require verified new proofs and server-sealed original metadata. */
export class IdentityContinuations {
  constructor(private readonly identity: CurrentIdentity, private readonly current: CurrentProjectAccess, private readonly now: () => number = Date.now) {}

  private static session(status: ICurrentIdentity): IIdentityContinuation['session'] {
    const { id, personId, kind, grantId, createdAt, expiresAt } = status.session;
    return { id, personId, kind, createdAt, expiresAt, ...(grantId === undefined ? {} : { grantId }) };
  }

  private static witness(proof: IAccessProof, status: ICurrentIdentity): IIdentityAncestorWitness {
    const firstChild = status.grants.filter((one) => one.kind === 'delegated').at(-1);
    const ancestorTokenId = proof.kind === 'delegated' ? firstChild?.parentTokenId : proof.tokenId;
    if (!ancestorTokenId) throw new IdentityError('INVALID_PASS');
    return { issuer: proof.issuer, audience: proof.audience, personId: proof.personId, sessionId: proof.sessionId,
      rootKind: status.session.kind, rootGrantId: status.session.grantId ?? null, ancestorTokenId };
  }

  async seal(proof: IAccessProof, projectId: string): Promise<IIdentityContinuation> {
    const status = await this.identity.read(proof);
    const snapshot = await this.current.readForMutation(proof, projectId);
    const floor = new AccessPolicy(projectId, snapshot.current.scopeIds).snapshot(snapshot.current, snapshot.operations);
    const expiresAtMs = Math.min(proof.expiresAt, status.session.expiresAt, ...status.grants.map((one) => one.expiresAt)) * 1000;
    if (expiresAtMs <= this.now()) throw new IdentityError('INVALID_PASS');
    // Explicit metadata only; there is no raw token, 10s decision lease, RPC binding or Promise.
    return JSON.parse(JSON.stringify({ projectId, proof, session: IdentityContinuations.session(status), grants: status.grants,
      witness: IdentityContinuations.witness(proof, status), floor, expiresAtMs })) as IIdentityContinuation;
  }

  async allow(sealed: IIdentityContinuation, verified: IAccessProof, target: { readonly projectId: string; readonly permission: string; readonly scopeId: string }): Promise<void> {
    if (!sealed || sealed.projectId !== target.projectId || !Number.isSafeInteger(sealed.expiresAtMs)
      || sealed.expiresAtMs <= this.now()) throw new IdentityError('INVALID_PASS');
    const old = await this.identity.read(sealed.proof);
    const selected = await this.identity.read(verified);
    if (JSON.stringify(IdentityContinuations.session(old)) !== JSON.stringify(sealed.session)
      || JSON.stringify(old.grants) !== JSON.stringify(sealed.grants)
      || JSON.stringify(IdentityContinuations.witness(sealed.proof, old)) !== JSON.stringify(sealed.witness)
      || JSON.stringify(IdentityContinuations.witness(verified, selected)) !== JSON.stringify(sealed.witness)) throw new IdentityError('FORBIDDEN');
    // Finite issuance floor cannot expand when roles, catalogue operations or scopes change later.
    if (!Array.isArray(sealed.floor) || !sealed.floor.some((one: IProjectAllowance) => one.projectId === target.projectId
      && one.permission === target.permission && one.scopeId === target.scopeId)) throw new IdentityError('FORBIDDEN');
    if (sealed.expiresAtMs <= this.now()) throw new IdentityError('INVALID_PASS');
  }
}
