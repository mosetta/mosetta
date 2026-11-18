import { IdentityError, ProjectCataloguePolicy, ProjectAccessRevisions } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/identity/authorization';
import type { IInvitationAuthorityCheck, IInvitationChallenge } from './model';

const handles = new WeakMap<object, { owner: InvitationAuthority; input: string; value: IInvitationAuthorityCheck }>();
/** Root-only constructor must close over the selected fixed signed credential, never request JSON. */
export class InvitationAuthority {
  constructor(private readonly fresh: (challenge: IInvitationChallenge) => Promise<IInvitationAuthorityCheck>) {}

  async prepare(challenge: IInvitationChallenge): Promise<object> {
    const input = JSON.stringify(challenge);
    const result = await this.fresh(JSON.parse(input) as IInvitationChallenge);
    ProjectAccessRevisions.require(result.check.accessRevision);
    ProjectCataloguePolicy.witness(result.check.catalogue);
    // Copy only documented metadata; excess adapter fields cannot persist a raw bearer.
    const proof = result.check.proof;
    if (!proof || !ProjectAllowances.isId(proof.personId) || !ProjectAllowances.isId(proof.sessionId)
      || result.origin.session.id !== proof.sessionId || result.origin.session.personId !== proof.personId) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const check = { catalogue: result.check.catalogue, proof: { issuer: proof.issuer, audience: proof.audience,
      personId: proof.personId, sessionId: proof.sessionId, tokenId: proof.tokenId, kind: proof.kind, issuedAt: proof.issuedAt,
      expiresAt: proof.expiresAt, via: [...proof.via], ...(proof.grantId ? { grantId: proof.grantId } : {}),
      ...(proof.parentTokenId ? { parentTokenId: proof.parentTokenId } : {}) }, accessRevision: result.check.accessRevision,
    checkedAtMs: result.check.checkedAtMs, decisionDeadlineMs: result.check.decisionDeadlineMs, sourceDeadlineMs: result.check.sourceDeadlineMs,
    cacheable: result.check.cacheable, ceilingDigest: result.check.ceilingDigest };
    const session = result.origin.session;
    const origin = { session: { id: session.id, personId: session.personId, kind: session.kind, label: session.label,
      createdAt: session.createdAt, expiresAt: session.expiresAt, revokedAt: session.revokedAt,
      ...(session.grantId ? { grantId: session.grantId } : {}), ...(session.clientId ? { clientId: session.clientId } : {}) },
    grants: result.origin.grants.map((grant) => ({ id: grant.id, personId: grant.personId, sessionId: grant.sessionId,
      kind: grant.kind, audience: grant.audience, ceiling: grant.ceiling, issuedAt: grant.issuedAt, expiresAt: grant.expiresAt,
      revokedAt: grant.revokedAt, ...(grant.parentId ? { parentId: grant.parentId } : {}),
      ...(grant.parentTokenId ? { parentTokenId: grant.parentTokenId } : {}) })) };
    const value = JSON.parse(JSON.stringify({ check, origin, ceiling: ProjectAllowances.of({ may: result.ceiling }),
      operations: ProjectCataloguePolicy.operations(result.operations) })) as IInvitationAuthorityCheck;
    const handle = Object.freeze({}); handles.set(handle, { owner: this, input, value }); return handle;
  }

  consume(handle: object, challenge: IInvitationChallenge): IInvitationAuthorityCheck {
    const held = handles.get(handle); handles.delete(handle);
    if (!held || held.owner !== this || held.input !== JSON.stringify(challenge)) throw new IdentityError('INVALID_PASS');
    return held.value;
  }
}
