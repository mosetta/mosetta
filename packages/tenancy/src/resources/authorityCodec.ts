import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IResourceAuthorityCheck, IResourceSourcePolicy } from './model';

const SHA256_RE = /^[a-f0-9]{64}$/;
const ALLOWED_POLICY_SLOTS: ReadonlySet<string> = new Set(['personal', 'platform', 'content']);
const ALLOWED_POLICY_KEYS: ReadonlySet<string> = new Set(['slot', 'deploymentId', 'revision', 'pinId']);

export type TAuthorityErrorCode = 'INVALID_REQUEST' | 'IDENTITY_UNAVAILABLE';

/** Validates and copies `IResourceAuthorityCheck` metadata so raw credentials never cross SQL boundaries. */
export class ResourceAuthorityCodec {
  private static isValidProofIdentity(proof: IResourceAuthorityCheck['proof']): boolean {
    return AccessPassPolicy.text(proof.issuer, 2048)
      && AccessPassPolicy.text(proof.audience, 512)
      && AccessPassPolicy.text(proof.personId)
      && AccessPassPolicy.text(proof.sessionId)
      && AccessPassPolicy.text(proof.tokenId)
      && AccessPassPolicy.kind(proof.kind)
      && AccessPassPolicy.chain(proof.via);
  }

  private static isValidProof(proof: IResourceAuthorityCheck['proof'] | undefined): proof is IResourceAuthorityCheck['proof'] {
    if (!proof || !ResourceAuthorityCodec.isValidProofIdentity(proof)) return false;
    const validTimes = Number.isSafeInteger(proof.issuedAt) && proof.issuedAt >= 0
      && Number.isSafeInteger(proof.expiresAt) && proof.expiresAt > proof.issuedAt;
    if (!validTimes) return false;
    const validGrant = proof.kind === 'session'
      ? proof.grantId === undefined && proof.parentTokenId === undefined
      : AccessPassPolicy.text(proof.grantId);
    const validParent = proof.kind === 'delegated'
      ? AccessPassPolicy.text(proof.parentTokenId)
      : proof.parentTokenId === undefined;
    return validGrant && validParent;
  }

  private static isValidDeadlines(source: IResourceAuthorityCheck): boolean {
    const validRevision = Number.isSafeInteger(source.accessRevision) && source.accessRevision >= 0;
    const validCacheFlag = typeof source.cacheable === 'boolean';
    const validTimestamps = [source.checkedAtMs, source.decisionDeadlineMs, source.sourceDeadlineMs]
      .every((one) => Number.isSafeInteger(one) && one >= 0);
    if (!validRevision || !validCacheFlag || !validTimestamps) return false;
    if (source.sourceDeadlineMs <= source.checkedAtMs) return false;
    const validDecision = source.cacheable
      ? source.decisionDeadlineMs > source.checkedAtMs
      : source.decisionDeadlineMs === source.checkedAtMs;
    return validDecision && SHA256_RE.test(source.ceilingDigest);
  }

  private static isValidSourcePolicy(sourcePolicy: IResourceSourcePolicy | undefined): boolean {
    if (sourcePolicy === undefined) return true;
    if (!sourcePolicy || !ALLOWED_POLICY_SLOTS.has(sourcePolicy.slot)) return false;
    if (Object.keys(sourcePolicy).some((key) => !ALLOWED_POLICY_KEYS.has(key))) return false;
    return AccessPassPolicy.text(sourcePolicy.deploymentId, 512)
      && Number.isSafeInteger(sourcePolicy.revision) && sourcePolicy.revision >= 1
      && SHA256_RE.test(sourcePolicy.pinId);
  }

  static sanitize(source: IResourceAuthorityCheck, errorCode: TAuthorityErrorCode): IResourceAuthorityCheck {
    let catalogue: IResourceAuthorityCheck['catalogue'];
    try {
      catalogue = ProjectCataloguePolicy.witness(source?.catalogue);
    } catch {
      throw new IdentityError(errorCode);
    }
    const proof = source?.proof;
    if (!ResourceAuthorityCodec.isValidProof(proof)
      || !ResourceAuthorityCodec.isValidDeadlines(source)
      || !ResourceAuthorityCodec.isValidSourcePolicy(source.sourcePolicy)) {
      throw new IdentityError(errorCode);
    }
    const sourcePolicy = source.sourcePolicy;
    return {
      ...(sourcePolicy ? {
        sourcePolicy: {
          slot: sourcePolicy.slot,
          deploymentId: sourcePolicy.deploymentId,
          revision: sourcePolicy.revision,
          pinId: sourcePolicy.pinId,
        },
      } : {}),
      catalogue,
      proof: {
        issuer: proof.issuer,
        audience: proof.audience,
        personId: proof.personId,
        sessionId: proof.sessionId,
        tokenId: proof.tokenId,
        kind: proof.kind,
        issuedAt: proof.issuedAt,
        expiresAt: proof.expiresAt,
        via: [...proof.via],
        ...(proof.grantId === undefined ? {} : { grantId: proof.grantId }),
        ...(proof.parentTokenId === undefined ? {} : { parentTokenId: proof.parentTokenId }),
      },
      accessRevision: source.accessRevision,
      checkedAtMs: source.checkedAtMs,
      decisionDeadlineMs: source.decisionDeadlineMs,
      sourceDeadlineMs: source.sourceDeadlineMs,
      cacheable: source.cacheable,
      ceilingDigest: source.ceilingDigest,
    };
  }

  static serialize(source: IResourceAuthorityCheck, errorCode: TAuthorityErrorCode = 'INVALID_REQUEST'): string {
    return JSON.stringify(ResourceAuthorityCodec.sanitize(source, errorCode));
  }
}
