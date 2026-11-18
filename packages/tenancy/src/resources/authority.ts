import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IResourceAuthorityChallenge, IResourceAuthorityCheck, TReadFreshResourceAuthority } from './model';

interface IHandle { readonly owner: ResourceReservationAuthority; readonly challenge: string; readonly check: IResourceAuthorityCheck }
const handles = new WeakMap<object, IHandle>();

/** Construct only in trusted Root code, closing over one already selected original credential. */
export class ResourceReservationAuthority {
  constructor(private readonly readFreshAndAuthorize: TReadFreshResourceAuthority) {}

  async prepare(challenge: IResourceAuthorityChallenge): Promise<object> {
    const snapshot = JSON.stringify(challenge);
    const source = await this.readFreshAndAuthorize(JSON.parse(snapshot) as IResourceAuthorityChallenge, { fresh: true });
    const proof = source?.proof;
    const catalogue = ProjectCataloguePolicy.witness(source?.catalogue);
    if (!proof || !AccessPassPolicy.text(proof.issuer, 2048) || !AccessPassPolicy.text(proof.audience, 512)
      || !AccessPassPolicy.text(proof.personId) || !AccessPassPolicy.text(proof.sessionId) || !AccessPassPolicy.text(proof.tokenId)
      || !AccessPassPolicy.kind(proof.kind) || !AccessPassPolicy.chain(proof.via)
      || !Number.isSafeInteger(proof.issuedAt) || proof.issuedAt < 0 || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= proof.issuedAt
      || (proof.kind === 'session' ? proof.grantId !== undefined || proof.parentTokenId !== undefined : !AccessPassPolicy.text(proof.grantId))
      || (proof.kind === 'delegated' ? !AccessPassPolicy.text(proof.parentTokenId) : proof.parentTokenId !== undefined)
      || !Number.isSafeInteger(source.accessRevision) || source.accessRevision < 0 || typeof source.cacheable !== 'boolean'
      || ![source.checkedAtMs, source.decisionDeadlineMs, source.sourceDeadlineMs].every((one) => Number.isSafeInteger(one) && one >= 0)
      || source.sourceDeadlineMs <= source.checkedAtMs
      || (source.cacheable ? source.decisionDeadlineMs <= source.checkedAtMs : source.decisionDeadlineMs !== source.checkedAtMs)
      || !/^[a-f0-9]{64}$/.test(source.ceilingDigest)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const sourcePolicy = source.sourcePolicy;
    if (sourcePolicy !== undefined && (!sourcePolicy || !['personal', 'platform', 'content'].includes(sourcePolicy.slot)
      || Object.keys(sourcePolicy).some((key) => !['slot', 'deploymentId', 'revision', 'pinId'].includes(key))
      || !AccessPassPolicy.text(sourcePolicy.deploymentId, 512) || !Number.isSafeInteger(sourcePolicy.revision) || sourcePolicy.revision < 1
      || !/^[a-f0-9]{64}$/.test(sourcePolicy.pinId))) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // Copy the verified metadata explicitly. Extra adapter fields can never persist a raw token.
    const check: IResourceAuthorityCheck = { ...(sourcePolicy ? { sourcePolicy: { slot: sourcePolicy.slot, deploymentId: sourcePolicy.deploymentId, revision: sourcePolicy.revision, pinId: sourcePolicy.pinId } } : {}), catalogue, proof: { issuer: proof.issuer, audience: proof.audience, personId: proof.personId,
      sessionId: proof.sessionId, tokenId: proof.tokenId, kind: proof.kind, issuedAt: proof.issuedAt, expiresAt: proof.expiresAt, via: [...proof.via],
      ...(proof.grantId === undefined ? {} : { grantId: proof.grantId }), ...(proof.parentTokenId === undefined ? {} : { parentTokenId: proof.parentTokenId }) },
    accessRevision: source.accessRevision, checkedAtMs: source.checkedAtMs, decisionDeadlineMs: source.decisionDeadlineMs,
    sourceDeadlineMs: source.sourceDeadlineMs, cacheable: source.cacheable, ceilingDigest: source.ceilingDigest };
    const handle = Object.freeze({});
    handles.set(handle, { owner: this, challenge: snapshot, check });
    return handle;
  }

  /** Synchronous one-use consumption; a JSON copy or a handle from another authority is invalid. */
  consume(handle: object, challenge: IResourceAuthorityChallenge): IResourceAuthorityCheck {
    const held = handles.get(handle);
    handles.delete(handle);
    if (!held || held.owner !== this || held.challenge !== JSON.stringify(challenge)) throw new IdentityError('INVALID_PASS');
    return held.check;
  }
}
