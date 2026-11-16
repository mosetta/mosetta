import { IdentityError } from '../errors/identityError';
import type { IIdentitySession, IIdentitySessions } from './model';

/** An in-memory identity service adapter; persistent hosts provide a transactional implementation. */
export class MemoryIdentitySessions implements IIdentitySessions {
  private readonly sessions = new Map<string, IIdentitySession>();

  private readonly refreshes = new Map<string, { sessionId: string; used: boolean }>();

  create(session: IIdentitySession, refreshHash: string): Promise<void> {
    if (this.sessions.has(session.id) || this.refreshes.has(refreshHash)) return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    this.sessions.set(session.id, { ...session });
    this.refreshes.set(refreshHash, { sessionId: session.id, used: false });
    return Promise.resolve();
  }

  rotate(hash: string, replacement: string, now: number): Promise<IIdentitySession | null> {
    const held = this.refreshes.get(hash);
    const session = held && this.sessions.get(held.sessionId);
    if (!held || !session || session.revokedAt !== null || session.expiresAt <= now) return Promise.resolve(null);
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
}
