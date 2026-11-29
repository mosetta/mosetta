import { ProgramFamilyApproval } from './programApproval';
import type { IIdentityCode } from '../codes/model';
import { IdentityError } from '../errors/identityError';
import { IdentityGrantPolicy } from '../grants/grantPolicy';
import type { IIdentityGrant, IIdentityGrants } from '../grants/model';
import type { IIdentitySession, IIdentitySessions } from './model';

/** An in-memory identity service adapter; persistent hosts provide a transactional implementation. */
export class MemoryIdentitySessions implements IIdentitySessions, IIdentityGrants {
  private readonly sessions = new Map<string, IIdentitySession>();

  private readonly refreshes = new Map<string, { sessionId: string; used: boolean }>();

  private readonly grants = new Map<string, IIdentityGrant>();

  private static matchesProgramGrant(session: IIdentitySession, valid: IIdentityGrant | null): boolean {
    return !!valid && valid.kind === 'program' && valid.id === session.grantId
      && valid.personId === session.personId && valid.sessionId === session.id
      && valid.expiresAt === session.expiresAt && valid.issuedAt === session.createdAt && valid.revokedAt === null;
  }

  private static matchesParentGrant(valid: IIdentityGrant, parent: IIdentityGrant | null | undefined): boolean {
    if (valid.parentId === undefined) return true;
    return !!parent && parent.personId === valid.personId && parent.sessionId === valid.sessionId
      && parent.revokedAt === null && parent.expiresAt >= valid.expiresAt;
  }

  private static canAttachGrant(valid: IIdentityGrant, session: IIdentitySession | undefined, parent: IIdentityGrant | null | undefined): boolean {
    if (valid.kind !== 'delegated' || valid.revokedAt !== null || !session || session.personId !== valid.personId) return false;
    if (session.revokedAt !== null || session.createdAt > valid.issuedAt || session.expiresAt < valid.expiresAt || session.expiresAt <= valid.issuedAt) return false;
    if (session.kind === 'program' && valid.parentId === undefined) return false;
    return MemoryIdentitySessions.matchesParentGrant(valid, parent);
  }

  create(session: IIdentitySession, refreshHash: string, grant: IIdentityGrant | null): Promise<void> {
    const valid = grant === null ? null : IdentityGrantPolicy.copy(grant);
    const matches = session.kind === 'program' ? MemoryIdentitySessions.matchesProgramGrant(session, valid) : grant === null;
    if (!matches) return Promise.reject(new IdentityError('INVALID_ISSUANCE'));
    if (this.sessions.has(session.id) || this.refreshes.has(refreshHash) || (valid && this.grants.has(valid.id))) {
      return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    }
    this.sessions.set(session.id, { ...session });
    this.refreshes.set(refreshHash, { sessionId: session.id, used: false });
    if (valid) this.grants.set(valid.id, valid);
    return Promise.resolve();
  }

  createProgram(
    ...args: [session: IIdentitySession, hash: string, grant: IIdentityGrant, approval: IIdentityCode, now: number]
  ): Promise<void> {
    const [session, hash, grant, approval, now] = args;
    const parent = this.sessions.get(approval.sessionId);
    if (!ProgramFamilyApproval.matches(session, grant, approval, now) || !parent || parent.kind !== 'session'
      || parent.personId !== approval.personId || parent.revokedAt !== null || parent.createdAt > approval.createdAt
      || parent.expiresAt <= now) return Promise.reject(new IdentityError('INVALID_PASS'));
    // Validation and all map writes are synchronous: revoke cannot interleave between them.
    return this.create(session, hash, grant);
  }

  branch(
    ...args: [sessionId: string, personId: string, refreshHash: string, now: number]
  ): Promise<IIdentitySession | null> {
    const [sessionId, personId, refreshHash, now] = args;
    const session = this.sessions.get(sessionId);
    if (!session || session.personId !== personId || session.kind !== 'session' || session.revokedAt !== null || session.expiresAt <= now) return Promise.resolve(null);
    if (this.refreshes.has(refreshHash)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.refreshes.set(refreshHash, { sessionId, used: false });
    return Promise.resolve({ ...session });
  }

  rotate(hash: string, replacement: string, now: number): Promise<IIdentitySession | null> {
    const held = this.refreshes.get(hash);
    const session = held && this.sessions.get(held.sessionId);
    if (!held || !session || session.revokedAt !== null || session.expiresAt <= now) return Promise.resolve(null);
    const root = session.grantId === undefined ? null : this.grants.get(session.grantId);
    if (session.kind === 'program' && (!root || root.revokedAt !== null || root.expiresAt <= now)) return Promise.resolve(null);
    if (held.used) {
      this.sessions.set(session.id, { ...session, revokedAt: now });
      return Promise.resolve(null);
    }
    if (this.refreshes.has(replacement)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    held.used = true;
    this.refreshes.set(replacement, { sessionId: session.id, used: false });
    return Promise.resolve({ ...session });
  }

  read(id: string): Promise<IIdentitySession | null> {
    const session = this.sessions.get(id);
    return Promise.resolve(session ? { ...session } : null);
  }

  readRefresh(hash: string): Promise<IIdentitySession | null> {
    const held = this.refreshes.get(hash);
    return held ? this.read(held.sessionId) : Promise.resolve(null);
  }

  list(personId: string): Promise<readonly IIdentitySession[]> {
    return Promise.resolve([...this.sessions.values()].filter((one) => one.personId === personId)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).map((one) => ({ ...one })));
  }

  revoke(id: string, personId: string, now: number): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session || session.personId !== personId) return Promise.resolve(false);
    if (session.revokedAt === null) this.sessions.set(id, { ...session, revokedAt: now });
    return Promise.resolve(true);
  }

  grant(id: string): Promise<IIdentityGrant | null> {
    return Promise.resolve(IdentityGrantPolicy.copy(this.grants.get(id)));
  }

  createGrant(grant: IIdentityGrant): Promise<void> {
    const valid = IdentityGrantPolicy.copy(grant);
    const session = valid ? this.sessions.get(valid.sessionId) : undefined;
    const parent = valid?.parentId === undefined ? null : this.grants.get(valid.parentId);
    if (!valid || !MemoryIdentitySessions.canAttachGrant(valid, session, parent)) return Promise.reject(new IdentityError('INVALID_ISSUANCE'));
    if (this.grants.has(valid.id)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.grants.set(valid.id, valid);
    return Promise.resolve();
  }

  revokeGrant(id: string, personId: string, now: number): Promise<boolean> {
    const grant = this.grants.get(id);
    if (!grant || grant.personId !== personId) return Promise.resolve(false);
    if (grant.revokedAt === null) this.grants.set(id, { ...grant, revokedAt: now });
    const session = this.sessions.get(grant.sessionId);
    if (grant.kind === 'program' && session?.revokedAt === null) this.sessions.set(session.id, { ...session, revokedAt: now });
    return Promise.resolve(true);
  }
}
