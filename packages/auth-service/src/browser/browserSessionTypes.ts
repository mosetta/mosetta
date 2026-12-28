import type { IIdentityTokens } from '@mosetta/identity';
import type { IBrowserLoginComplete, IBrowserLoginInput, IBrowserLoginPrepared, TIdentityReply } from '../transport/transport';
import type { IAccountAttemptStorage, TAccountProgramResult } from './accountProgram';

export interface IBrowserSessionRevokeResult {
  readonly revoked: boolean;
  readonly personId: string | null;
}

export interface IBrowserSessionBinding {
  install(tokens: IIdentityTokens): Promise<TIdentityReply<void>>;
  access(): Promise<TIdentityReply<string>>;
  revoke(): Promise<TIdentityReply<boolean>>;
  revokeWithOwner?(): Promise<TIdentityReply<IBrowserSessionRevokeResult>>;
  prepare(input: IBrowserLoginInput): Promise<TIdentityReply<IBrowserLoginPrepared>>;
  complete(state: string, code: string): Promise<TIdentityReply<IBrowserLoginComplete>>;
  prepareProgram?(label: string, actorAccess: string): Promise<TIdentityReply<{ authorizationUrl: string }>>;
  completeProgram?(state: string, code: string | null, actorAccess: string): Promise<TIdentityReply<TAccountProgramResult>>;
}

/** Semantic port for opening a browser session slot without leaking host storage primitives. */
export interface IBrowserSessionStore {
  open(slotId: string): IBrowserSessionBinding;
}

export interface IBrowserSessionRow {
  access: string;
  refresh: string;
  person_id: string;
  session_id: string;
  access_expires: number;
  session_expires: number;
  status: 'ready' | 'uncertain';
  revision: number;
  claim_token: string | null;
  claim_expires_at: number | null;
}

export interface IBrowserLoginRow {
  origin: string;
  verifier: string | null;
  state_hash: string;
  return_to: string;
  expires_at: number;
  status: 'pending' | 'uncertain' | 'complete';
  code_hash: string | null;
  claim_token: string | null;
  claim_expires_at: number | null;
}

export interface IBrowserSessionControllerOptions {
  /** Clock in milliseconds (default: Date.now). */
  readonly nowMs?: () => number;
  /** Lease duration for an in-flight CAS claim before treating the owner as crashed (default: 15_000 ms). */
  readonly leaseMs?: number;
  /** Maximum time a concurrent caller polls for an active in-flight lease to commit (default: 3_000 ms). */
  readonly waitTimeoutMs?: number;
  /** Initial polling backoff while waiting on an active in-flight lease (default: 15 ms). */
  readonly pollIntervalMs?: number;
}

/** Portable async, slot-keyed CAS storage adapter for one browser cookie slot. */
export interface IBrowserSessionSlotStorage {
  readonly slotId: string;
  readSession(): Promise<IBrowserSessionRow | null>;
  insertSessionIfEmpty(row: IBrowserSessionRow): Promise<boolean>;
  claimSessionRefresh(expectedRevision: number, claimToken: string, claimExpiresAt: number): Promise<IBrowserSessionRow | null>;
  commitSessionRefresh(claimToken: string, next: IBrowserSessionRow): Promise<boolean>;
  settleSessionUncertain(claimToken: string): Promise<boolean>;
  expireSessionClaim(claimToken: string, nowMs: number): Promise<boolean>;
  deleteSessionIfClaimed(claimToken: string): Promise<boolean>;
  readLogin(): Promise<IBrowserLoginRow | null>;
  createLoginIfEmpty(row: IBrowserLoginRow): Promise<boolean>;
  claimLogin(stateHash: string, codeHash: string, claimToken: string, claimExpiresAt: number): Promise<IBrowserLoginRow | null>;
  completeLoginAndWriteSession(claimToken: string, session: IBrowserSessionRow): Promise<boolean>;
  settleLoginUncertain(claimToken: string): Promise<boolean>;
  expireLoginClaim(claimToken: string, nowMs: number): Promise<boolean>;
  deleteSessionAndLogin(): Promise<void>;
  readonly programStorage?: IAccountAttemptStorage;
}

export const BROWSER_SESSION_SCHEMA = 'CREATE TABLE IF NOT EXISTS browser_session ('
  + 'slot_id TEXT PRIMARY KEY, '
  + 'access TEXT NOT NULL, '
  + 'refresh TEXT NOT NULL, '
  + 'person_id TEXT NOT NULL, '
  + 'session_id TEXT NOT NULL, '
  + 'access_expires INTEGER NOT NULL, '
  + 'session_expires INTEGER NOT NULL, '
  + 'status TEXT NOT NULL, '
  + 'revision INTEGER NOT NULL DEFAULT 1, '
  + 'claim_token TEXT, '
  + 'claim_expires_at INTEGER)';

export const BROWSER_LOGIN_SCHEMA = 'CREATE TABLE IF NOT EXISTS browser_login ('
  + 'slot_id TEXT PRIMARY KEY, '
  + 'origin TEXT NOT NULL, '
  + 'verifier TEXT, '
  + 'state_hash TEXT NOT NULL, '
  + 'return_to TEXT NOT NULL, '
  + 'expires_at INTEGER NOT NULL, '
  + 'status TEXT NOT NULL, '
  + 'code_hash TEXT, '
  + 'claim_token TEXT, '
  + 'claim_expires_at INTEGER)';
