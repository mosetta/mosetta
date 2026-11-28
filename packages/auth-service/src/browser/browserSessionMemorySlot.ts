import { MemoryAccountAttemptStorage } from './accountProgram';
import type { IAccountAttemptStorage } from './accountProgram';
import type {
  IBrowserLoginRow,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
} from './browserSessionTypes';

/** Portable in-memory CAS slot storage for local runs, VPS/Node testing, and pure unit tests. */
export class MemoryBrowserSessionSlotStorage implements IBrowserSessionSlotStorage {
  private sessionRow: IBrowserSessionRow | null = null;

  private loginRow: IBrowserLoginRow | null = null;

  constructor(
    readonly slotId = 'default',
    readonly programStorage: IAccountAttemptStorage = new MemoryAccountAttemptStorage(),
  ) {}

  readSession(): Promise<IBrowserSessionRow | null> {
    return Promise.resolve(this.sessionRow ? { ...this.sessionRow } : null);
  }

  insertSessionIfEmpty(row: IBrowserSessionRow): Promise<boolean> {
    if (this.sessionRow) return Promise.resolve(false);
    this.sessionRow = { ...row, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  claimSessionRefresh(expectedRevision: number, claimToken: string, claimExpiresAt: number): Promise<IBrowserSessionRow | null> {
    if (!this.sessionRow || this.sessionRow.status !== 'ready' || this.sessionRow.revision !== expectedRevision) {
      return Promise.resolve(null);
    }
    this.sessionRow = {
      ...this.sessionRow,
      status: 'uncertain',
      claim_token: claimToken,
      claim_expires_at: claimExpiresAt,
    };
    return Promise.resolve({ ...this.sessionRow });
  }

  commitSessionRefresh(claimToken: string, next: IBrowserSessionRow): Promise<boolean> {
    if (!this.sessionRow || this.sessionRow.status !== 'uncertain' || this.sessionRow.claim_token !== claimToken) {
      return Promise.resolve(false);
    }
    this.sessionRow = { ...next, status: 'ready', claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  settleSessionUncertain(claimToken: string): Promise<boolean> {
    if (!this.sessionRow || this.sessionRow.status !== 'uncertain' || this.sessionRow.claim_token !== claimToken) {
      return Promise.resolve(false);
    }
    this.sessionRow = { ...this.sessionRow, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  expireSessionClaim(claimToken: string, nowMs: number): Promise<boolean> {
    if (
      !this.sessionRow
      || this.sessionRow.status !== 'uncertain'
      || this.sessionRow.claim_token !== claimToken
      || this.sessionRow.claim_expires_at === null
      || this.sessionRow.claim_expires_at > nowMs
    ) {
      return Promise.resolve(false);
    }
    this.sessionRow = { ...this.sessionRow, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  deleteSessionIfClaimed(claimToken: string): Promise<boolean> {
    if (!this.sessionRow || this.sessionRow.status !== 'uncertain' || this.sessionRow.claim_token !== claimToken) {
      return Promise.resolve(false);
    }
    this.sessionRow = null;
    return Promise.resolve(true);
  }

  readLogin(): Promise<IBrowserLoginRow | null> {
    return Promise.resolve(this.loginRow ? { ...this.loginRow } : null);
  }

  createLoginIfEmpty(row: IBrowserLoginRow): Promise<boolean> {
    if (this.sessionRow || this.loginRow) return Promise.resolve(false);
    this.loginRow = { ...row, status: 'pending', code_hash: null, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  claimLogin(
    ...args: [stateHash: string, codeHash: string, claimToken: string, claimExpiresAt: number]
  ): Promise<IBrowserLoginRow | null> {
    const [stateHash, codeHash, claimToken, claimExpiresAt] = args;
    if (
      !this.loginRow
      || this.loginRow.status !== 'pending'
      || this.loginRow.state_hash !== stateHash
      || !this.loginRow.verifier
    ) {
      return Promise.resolve(null);
    }
    this.loginRow = {
      ...this.loginRow,
      status: 'uncertain',
      code_hash: codeHash,
      claim_token: claimToken,
      claim_expires_at: claimExpiresAt,
    };
    return Promise.resolve({ ...this.loginRow });
  }

  completeLoginAndWriteSession(claimToken: string, session: IBrowserSessionRow): Promise<boolean> {
    if (!this.loginRow || this.loginRow.status !== 'uncertain' || this.loginRow.claim_token !== claimToken) {
      return Promise.resolve(false);
    }
    this.sessionRow = { ...session, status: 'ready', claim_token: null, claim_expires_at: null };
    this.loginRow = { ...this.loginRow, status: 'complete', verifier: null, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  settleLoginUncertain(claimToken: string): Promise<boolean> {
    if (!this.loginRow || this.loginRow.status !== 'uncertain' || this.loginRow.claim_token !== claimToken) {
      return Promise.resolve(false);
    }
    this.loginRow = { ...this.loginRow, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  expireLoginClaim(claimToken: string, nowMs: number): Promise<boolean> {
    if (
      !this.loginRow
      || this.loginRow.status !== 'uncertain'
      || this.loginRow.claim_token !== claimToken
      || this.loginRow.claim_expires_at === null
      || this.loginRow.claim_expires_at > nowMs
    ) {
      return Promise.resolve(false);
    }
    this.loginRow = { ...this.loginRow, claim_token: null, claim_expires_at: null };
    return Promise.resolve(true);
  }

  deleteSessionAndLogin(): Promise<void> {
    this.sessionRow = null;
    this.loginRow = null;
    return Promise.resolve();
  }
}
