import { IdentityError } from '../errors/identityError';
import { IdentityGrantPolicy } from '../grants/grantPolicy';
import type { IAccessProof } from '../access/model';
import type { IIdentityGrant, IIdentityGrants } from '../grants/model';
import type { IIdentitySession, IIdentitySessions } from '../sessions/model';

type TFamilySnapshot = Awaited<ReturnType<NonNullable<IIdentitySessions['readFamily']>>>;

export interface ICurrentIdentity {
  readonly session: IIdentitySession;
  readonly grants: readonly IIdentityGrant[];
  readonly checkedAtMs: number;
}

/** Checks the original family and every grant without needing a project or content permission. */
export class CurrentIdentity {
  constructor(
    private readonly sessions: IIdentitySessions,
    private readonly grants: IIdentityGrants,
    private readonly now: () => number = Date.now,
  ) {}

  private static matchesSessionKind(record: IIdentitySession, proof: IAccessProof): boolean {
    if (proof.kind === 'session') return record.kind === 'session' && record.grantId === undefined;
    if (proof.kind === 'program') return record.kind === 'program' && record.grantId === proof.grantId;
    return true;
  }

  private static isValidSession(record: IIdentitySession | null, proof: IAccessProof, nowMs: number): record is IIdentitySession {
    if (!record || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= record.createdAt) return false;
    if ((record.kind !== 'session' && record.kind !== 'program') || record.id !== proof.sessionId || record.personId !== proof.personId || record.revokedAt !== null) return false;
    if (record.expiresAt * 1000 <= nowMs || proof.expiresAt > record.expiresAt || proof.issuedAt < record.createdAt) return false;
    return CurrentIdentity.matchesSessionKind(record, proof);
  }

  private static isValidGrantLink(
    grant: IIdentityGrant | null,
    context: { readonly id: string; readonly proof: IAccessProof; readonly session: IIdentitySession; readonly isLeaf: boolean; readonly nowMs: number },
  ): grant is IIdentityGrant {
    if (!grant || grant.id !== context.id || grant.personId !== context.proof.personId || grant.sessionId !== context.proof.sessionId) return false;
    if (grant.revokedAt !== null || grant.expiresAt * 1000 <= context.nowMs || grant.expiresAt < context.proof.expiresAt) return false;
    if (grant.issuedAt > context.proof.issuedAt || grant.expiresAt > context.session.expiresAt) return false;
    if (context.isLeaf && (grant.kind !== context.proof.kind || grant.audience !== context.proof.audience || grant.parentTokenId !== context.proof.parentTokenId)) return false;
    return true;
  }

  private static isValidChainRoot(out: readonly IIdentityGrant[], session: IIdentitySession): boolean {
    const root = out.at(-1);
    if (!root) return false;
    if (session.kind === 'program') return root.id === session.grantId && root.kind === 'program';
    return root.kind === 'delegated';
  }

  private async session(proof: IAccessProof, snapshot?: TFamilySnapshot): Promise<IIdentitySession> {
    const record = snapshot ? snapshot.session : await this.sessions.read(proof.sessionId);
    if (!CurrentIdentity.isValidSession(record, proof, this.now())) throw new IdentityError('INVALID_PASS');
    return record;
  }

  private async chain(proof: IAccessProof, session: IIdentitySession, snapshot?: TFamilySnapshot): Promise<IIdentityGrant[]> {
    if (proof.kind === 'session') return [];
    const out: IIdentityGrant[] = [];
    const seen = new Set<string>();
    let id = proof.grantId;
    while (id !== undefined) {
      if (seen.has(id) || out.length >= 9) throw new IdentityError('INVALID_PASS');
      seen.add(id);
      const raw = snapshot ? snapshot.grants.find((one) => one?.id === id) : await this.grants.grant(id);
      const grant = IdentityGrantPolicy.copy(raw);
      if (!CurrentIdentity.isValidGrantLink(grant, { id, proof, session, isLeaf: out.length === 0, nowMs: this.now() })) {
        throw new IdentityError('INVALID_PASS');
      }
      out.push(grant);
      id = grant.parentId;
    }
    if (!CurrentIdentity.isValidChainRoot(out, session)) throw new IdentityError('INVALID_PASS');
    return out;
  }

  async read(proof: IAccessProof): Promise<ICurrentIdentity> {
    const checkedAtMs = this.now();
    if (!Number.isSafeInteger(checkedAtMs) || checkedAtMs < 0) throw new IdentityError('INVALID_CONFIG');
    if (proof.expiresAt * 1000 <= checkedAtMs) throw new IdentityError('INVALID_PASS');
    // Only one adapter owning both ports can replace their reads with one coherent snapshot.
    const snapshot = Object.is(this.sessions, this.grants) && this.sessions.readFamily
      ? await this.sessions.readFamily(proof.sessionId, proof.kind === 'session' ? undefined : proof.grantId) : undefined;
    const session = await this.session(proof, snapshot);
    const grants = await this.chain(proof, session, snapshot);
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    return { session, grants, checkedAtMs };
  }
}
