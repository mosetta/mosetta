import { IdentityAuthorizationCodes, IdentityError, IdentityRedirects, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityTokens } from '@mosetta/identity';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { IdentityReplies } from '../transport/transport';
import type { IBrowserLoginComplete, IBrowserLoginInput, IBrowserLoginPrepared, TIdentityReply } from '../transport/transport';
import type { IIdentityRuntime } from '../http/runtime';
import {
  IdentityAccountProgramAttempts,
  MemoryAccountAttemptStorage,
  SqlAccountAttemptStorage,
} from './accountProgram';
import type { IAccountAttemptStorage, TAccountProgramResult } from './accountProgram';

export interface IBrowserSessionBinding {
  install(tokens: IIdentityTokens): Promise<TIdentityReply<void>>;
  access(): Promise<TIdentityReply<string>>;
  revoke(): Promise<TIdentityReply<boolean>>;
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

const DEFAULT_LEASE_MS = 15_000;
const DEFAULT_WAIT_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 15;
const MAX_POLL_INTERVAL_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

/** Portable per-slot CAS storage backed by a shared ISqlDatabase (D1, Node SQLite, Turso, or DO RPC). */
class SqlBrowserSessionSlot implements IBrowserSessionSlotStorage {
  constructor(
    private readonly db: ISqlDatabase,
    readonly slotId: string,
    private readonly ensureSchema: () => Promise<void>,
    readonly programStorage: IAccountAttemptStorage,
  ) {}

  async readSession(): Promise<IBrowserSessionRow | null> {
    await this.ensureSchema();
    return this.db.prepare('SELECT * FROM browser_session WHERE slot_id = ?').bind(this.slotId).first<IBrowserSessionRow>();
  }

  async insertSessionIfEmpty(row: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const inserted = await this.db.prepare(
      'INSERT OR IGNORE INTO browser_session '
      + '(slot_id, access, refresh, person_id, session_id, access_expires, session_expires, status, revision, claim_token, claim_expires_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL) RETURNING slot_id',
    ).bind(
      this.slotId, row.access, row.refresh, row.person_id, row.session_id,
      row.access_expires, row.session_expires, row.status, row.revision,
    ).first<{ slot_id: string }>();
    return inserted !== null;
  }

  async claimSessionRefresh(expectedRevision: number, claimToken: string, claimExpiresAt: number): Promise<IBrowserSessionRow | null> {
    await this.ensureSchema();
    return this.db.prepare(
      'UPDATE browser_session SET status = \'uncertain\', claim_token = ?, claim_expires_at = ? '
      + 'WHERE slot_id = ? AND status = \'ready\' AND revision = ? RETURNING *',
    ).bind(claimToken, claimExpiresAt, this.slotId, expectedRevision).first<IBrowserSessionRow>();
  }

  async commitSessionRefresh(claimToken: string, next: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET access = ?, refresh = ?, person_id = ?, session_id = ?, '
      + 'access_expires = ?, session_expires = ?, status = \'ready\', revision = ?, claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(
      next.access, next.refresh, next.person_id, next.session_id,
      next.access_expires, next.session_expires, next.revision,
      this.slotId, claimToken,
    ).first<{ slot_id: string }>();
    return updated !== null;
  }

  async settleSessionUncertain(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return updated !== null;
  }

  async expireSessionClaim(claimToken: string, nowMs: number): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_session SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? AND claim_expires_at IS NOT NULL AND claim_expires_at <= ? '
      + 'RETURNING slot_id',
    ).bind(this.slotId, claimToken, nowMs).first<{ slot_id: string }>();
    return updated !== null;
  }

  async deleteSessionIfClaimed(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const deleted = await this.db.prepare(
      'DELETE FROM browser_session WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return deleted !== null;
  }

  async readLogin(): Promise<IBrowserLoginRow | null> {
    await this.ensureSchema();
    return this.db.prepare('SELECT * FROM browser_login WHERE slot_id = ?').bind(this.slotId).first<IBrowserLoginRow>();
  }

  async createLoginIfEmpty(row: IBrowserLoginRow): Promise<boolean> {
    await this.ensureSchema();
    const inserted = await this.db.prepare(
      'INSERT OR IGNORE INTO browser_login '
      + '(slot_id, origin, verifier, state_hash, return_to, expires_at, status, code_hash, claim_token, claim_expires_at) '
      + 'SELECT ?, ?, ?, ?, ?, ?, \'pending\', NULL, NULL, NULL '
      + 'WHERE NOT EXISTS (SELECT 1 FROM browser_session WHERE slot_id = ?) '
      + 'RETURNING slot_id',
    ).bind(
      this.slotId, row.origin, row.verifier, row.state_hash, row.return_to, row.expires_at,
      this.slotId,
    ).first<{ slot_id: string }>();
    return inserted !== null;
  }

  async claimLogin(stateHash: string, codeHash: string, claimToken: string, claimExpiresAt: number): Promise<IBrowserLoginRow | null> {
    await this.ensureSchema();
    return this.db.prepare(
      'UPDATE browser_login SET status = \'uncertain\', code_hash = ?, claim_token = ?, claim_expires_at = ? '
      + 'WHERE slot_id = ? AND status = \'pending\' AND state_hash = ? AND verifier IS NOT NULL RETURNING *',
    ).bind(codeHash, claimToken, claimExpiresAt, this.slotId, stateHash).first<IBrowserLoginRow>();
  }

  async completeLoginAndWriteSession(claimToken: string, session: IBrowserSessionRow): Promise<boolean> {
    await this.ensureSchema();
    const results = await this.db.batch([
      this.db.prepare(
        'INSERT OR REPLACE INTO browser_session '
        + '(slot_id, access, refresh, person_id, session_id, access_expires, session_expires, status, revision, claim_token, claim_expires_at) '
        + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL '
        + 'WHERE EXISTS (SELECT 1 FROM browser_login WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ?)',
      ).bind(
        this.slotId, session.access, session.refresh, session.person_id, session.session_id,
        session.access_expires, session.session_expires, session.status, session.revision,
        this.slotId, claimToken,
      ),
      this.db.prepare(
        'UPDATE browser_login SET status = \'complete\', verifier = NULL, claim_token = NULL, claim_expires_at = NULL '
        + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ?',
      ).bind(this.slotId, claimToken),
    ]);
    return Number(results[1]?.meta.changes ?? 0) === 1;
  }

  async settleLoginUncertain(claimToken: string): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_login SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? RETURNING slot_id',
    ).bind(this.slotId, claimToken).first<{ slot_id: string }>();
    return updated !== null;
  }

  async expireLoginClaim(claimToken: string, nowMs: number): Promise<boolean> {
    await this.ensureSchema();
    const updated = await this.db.prepare(
      'UPDATE browser_login SET claim_token = NULL, claim_expires_at = NULL '
      + 'WHERE slot_id = ? AND status = \'uncertain\' AND claim_token = ? AND claim_expires_at IS NOT NULL AND claim_expires_at <= ? '
      + 'RETURNING slot_id',
    ).bind(this.slotId, claimToken, nowMs).first<{ slot_id: string }>();
    return updated !== null;
  }

  async deleteSessionAndLogin(): Promise<void> {
    await this.ensureSchema();
    await this.db.batch([
      this.db.prepare('DELETE FROM browser_session WHERE slot_id = ?').bind(this.slotId),
      this.db.prepare('DELETE FROM browser_login WHERE slot_id = ?').bind(this.slotId),
    ]);
  }
}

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
    if (!this.sessionRow || this.sessionRow.status !== 'uncertain'
      || this.sessionRow.claim_token !== claimToken
      || this.sessionRow.claim_expires_at === null
      || this.sessionRow.claim_expires_at > nowMs) {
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

  claimLogin(stateHash: string, codeHash: string, claimToken: string, claimExpiresAt: number): Promise<IBrowserLoginRow | null> {
    if (!this.loginRow || this.loginRow.status !== 'pending'
      || this.loginRow.state_hash !== stateHash || !this.loginRow.verifier) {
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
    if (!this.loginRow || this.loginRow.status !== 'uncertain'
      || this.loginRow.claim_token !== claimToken
      || this.loginRow.claim_expires_at === null
      || this.loginRow.claim_expires_at > nowMs) {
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

/** Portable stateless CAS browser-session controller shared across Cloudflare, VPS, Lambda, and tests. */
export class BrowserSessionController implements IBrowserSessionBinding {
  private readonly nowMs: () => number;

  private readonly leaseMs: number;

  private readonly waitTimeoutMs: number;

  private readonly pollIntervalMs: number;

  constructor(
    private readonly slot: IBrowserSessionSlotStorage,
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
    options: IBrowserSessionControllerOptions = {},
  ) {
    this.nowMs = options.nowMs ?? Date.now;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  private async verified(tokens: IIdentityTokens, runtime: IIdentityRuntime, previous?: IBrowserSessionRow) {
    const proof = await runtime.verifier.verify(tokens?.accessToken);
    const current = await runtime.identity.read(proof);
    if (proof.kind !== 'session' || tokens.sessionId !== proof.sessionId || tokens.expiresAt !== proof.expiresAt
      || tokens.sessionExpiresAt !== current.session.expiresAt || typeof tokens.refreshToken !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/.test(tokens.refreshToken)
      || previous && (proof.personId !== previous.person_id || proof.sessionId !== previous.session_id
        || tokens.sessionExpiresAt !== previous.session_expires)) throw new IdentityError('INVALID_PASS');
    return proof;
  }

  private sessionRowFor(tokens: IIdentityTokens, personId: string, revision: number): IBrowserSessionRow {
    return {
      access: tokens.accessToken,
      refresh: tokens.refreshToken,
      person_id: personId,
      session_id: tokens.sessionId,
      access_expires: tokens.expiresAt,
      session_expires: tokens.sessionExpiresAt,
      status: 'ready',
      revision,
      claim_token: null,
      claim_expires_at: null,
    };
  }

  private async replayCompletedLogin(row: IBrowserLoginRow, codeHash: string): Promise<IBrowserLoginComplete> {
    const session = await this.slot.readSession();
    if (row.code_hash !== codeHash || !session) throw new IdentityError('INVALID_PASS');
    const runtime = this.runtimeOf();
    await runtime.identity.read(await runtime.verifier.verify(session.access));
    return { returnTo: row.return_to, sessionExpiresAt: session.session_expires };
  }

  private async waitForLoginCompletion(initial: IBrowserLoginRow, stateHash: string, codeHash: string): Promise<IBrowserLoginComplete> {
    const deadline = this.nowMs() + this.waitTimeoutMs;
    let pollDelay = this.pollIntervalMs;
    let row: IBrowserLoginRow | null = initial;
    while (true) {
      if (!row || row.expires_at <= this.nowSeconds() || row.state_hash !== stateHash) throw new IdentityError('INVALID_PASS');
      if (row.status === 'complete') return this.replayCompletedLogin(row, codeHash);
      const nowMs = this.nowMs();
      if (row.status !== 'uncertain' || row.claim_expires_at === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (row.claim_expires_at <= nowMs) {
        if (row.claim_token !== null) await this.slot.expireLoginClaim(row.claim_token, nowMs);
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      const remaining = Math.min(deadline, row.claim_expires_at) - nowMs;
      if (remaining <= 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
      await sleep(Math.min(pollDelay, remaining));
      pollDelay = Math.min(pollDelay * 2, MAX_POLL_INTERVAL_MS);
      row = await this.slot.readLogin();
    }
  }

  prepare(input: IBrowserLoginInput): Promise<TIdentityReply<IBrowserLoginPrepared>> {
    return IdentityReplies.capture(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['origin', 'projectId', 'returnTo'].includes(key))
        || !IdentityRedirects.valid(input.origin) || new URL(input.origin).origin !== input.origin
        || typeof input.returnTo !== 'string' || input.returnTo.length > 4096) throw new IdentityError('INVALID_REQUEST');
      const back = new URL(input.returnTo, input.origin);
      if (back.origin !== input.origin || back.pathname.startsWith('/__mosetta__/identity/')) throw new IdentityError('INVALID_REQUEST');
      const [existingSession, existingLogin] = await Promise.all([this.slot.readSession(), this.slot.readLogin()]);
      if (existingSession || existingLogin) throw new IdentityError('INVALID_REQUEST');
      const verifier = IdentitySecrets.random();
      const state = IdentitySecrets.random();
      const prepared = await this.runtimeOf().authorization.browserRequest({
        origin: input.origin,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        challenge: await IdentityAuthorizationCodes.challenge(verifier),
        state,
      });
      const inserted = await this.slot.createLoginIfEmpty({
        origin: input.origin,
        verifier,
        state_hash: await IdentitySecrets.hash(state),
        return_to: back.pathname + back.search + back.hash,
        expires_at: prepared.expiresAt,
        status: 'pending',
        code_hash: null,
        claim_token: null,
        claim_expires_at: null,
      });
      if (!inserted) throw new IdentityError('INVALID_REQUEST');
      return { ...prepared, state };
    });
  }

  complete(state: string, code: string): Promise<TIdentityReply<IBrowserLoginComplete>> {
    return IdentityReplies.capture(async () => {
      if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state) || typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
        throw new IdentityError('INVALID_PASS');
      }
      const [stateHash, codeHash, initial] = await Promise.all([
        IdentitySecrets.hash(state),
        IdentitySecrets.hash(code),
        this.slot.readLogin(),
      ]);
      if (!initial || initial.expires_at <= this.nowSeconds() || initial.state_hash !== stateHash) {
        throw new IdentityError('INVALID_PASS');
      }
      if (initial.status === 'complete') return this.replayCompletedLogin(initial, codeHash);
      if (initial.status === 'pending' && initial.verifier) {
        const claimToken = IdentitySecrets.random();
        const claimed = await this.slot.claimLogin(stateHash, codeHash, claimToken, this.nowMs() + this.leaseMs);
        if (claimed && claimed.verifier) {
          const runtime = this.runtimeOf();
          try {
            const tokens = await runtime.exchange.browser({
              code,
              clientId: 'browser:' + claimed.origin,
              redirectUri: claimed.origin + '/__mosetta__/identity/callback',
              verifier: claimed.verifier,
            });
            const proof = await this.verified(tokens, runtime);
            const committed = await this.slot.completeLoginAndWriteSession(claimToken, this.sessionRowFor(tokens, proof.personId, 1));
            if (!committed) throw new IdentityError('IDENTITY_UNAVAILABLE');
            return { returnTo: claimed.return_to, sessionExpiresAt: tokens.sessionExpiresAt };
          } catch (error) {
            await this.slot.settleLoginUncertain(claimToken).catch(() => undefined);
            throw error;
          }
        }
        const latest = await this.slot.readLogin();
        if (!latest) throw new IdentityError('INVALID_PASS');
        return this.waitForLoginCompletion(latest, stateHash, codeHash);
      }
      return this.waitForLoginCompletion(initial, stateHash, codeHash);
    });
  }

  install(tokens: IIdentityTokens): Promise<TIdentityReply<void>> {
    return IdentityReplies.capture(async () => {
      if (await this.slot.readSession()) throw new IdentityError('INVALID_ISSUANCE');
      const proof = await this.verified(tokens, this.runtimeOf());
      const inserted = await this.slot.insertSessionIfEmpty(this.sessionRowFor(tokens, proof.personId, 1));
      if (!inserted) throw new IdentityError('INVALID_ISSUANCE');
    });
  }

  private async runRefreshClaim(claimed: IBrowserSessionRow, claimToken: string): Promise<string> {
    const runtime = this.runtimeOf();
    try {
      const next = await runtime.service.refresh(claimed.refresh);
      const proof = await this.verified(next, runtime, claimed);
      const committed = await this.slot.commitSessionRefresh(
        claimToken,
        this.sessionRowFor(next, proof.personId, claimed.revision + 1),
      );
      if (!committed) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return next.accessToken;
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'INVALID_PASS') {
        await this.slot.deleteSessionIfClaimed(claimToken).catch(() => undefined);
      } else {
        // Persist settled uncertainty: a lost response or restart must never retry the old refresh.
        await this.slot.settleSessionUncertain(claimToken).catch(() => undefined);
      }
      throw error;
    }
  }

  access(): Promise<TIdentityReply<string>> {
    return IdentityReplies.capture(async () => {
      const deadline = this.nowMs() + this.waitTimeoutMs;
      let pollDelay = this.pollIntervalMs;
      while (true) {
        const row = await this.slot.readSession();
        const nowMs = this.nowMs();
        const now = Math.floor(nowMs / 1000);
        if (!row || row.session_expires <= now) throw new IdentityError('INVALID_PASS');
        if (row.status === 'ready') {
          if (row.access_expires > now + 15) return row.access;
          const claimToken = IdentitySecrets.random();
          const claimed = await this.slot.claimSessionRefresh(row.revision, claimToken, nowMs + this.leaseMs);
          if (claimed) return this.runRefreshClaim(claimed, claimToken);
          continue;
        }
        if (row.claim_expires_at === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
        if (row.claim_expires_at <= nowMs) {
          if (row.claim_token !== null) await this.slot.expireSessionClaim(row.claim_token, nowMs);
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const remaining = Math.min(deadline, row.claim_expires_at) - nowMs;
        if (remaining <= 0) throw new IdentityError('IDENTITY_UNAVAILABLE');
        await sleep(Math.min(pollDelay, remaining));
        pollDelay = Math.min(pollDelay * 2, MAX_POLL_INTERVAL_MS);
      }
    });
  }

  prepareProgram(label: string, actorAccess: string): Promise<TIdentityReply<{ authorizationUrl: string }>> {
    return IdentityReplies.capture(async () => {
      if (!this.slot.programStorage) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const row = await this.slot.readSession();
      if (!row || row.status !== 'ready') throw new IdentityError('INVALID_PASS');
      const runtime = this.runtimeOf();
      const proof = await runtime.verifier.verify(actorAccess);
      if (proof.kind !== 'session' || proof.personId !== row.person_id || proof.sessionId !== row.session_id) throw new IdentityError('INVALID_PASS');
      return new IdentityAccountProgramAttempts(
        this.slot.programStorage, runtime, this.issuerOriginOf(), () => this.nowSeconds(), this.slot.slotId,
      ).prepare(actorAccess, label);
    });
  }

  completeProgram(state: string, code: string | null, actorAccess: string): Promise<TIdentityReply<TAccountProgramResult>> {
    return IdentityReplies.capture(async () => {
      if (!this.slot.programStorage) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const row = await this.slot.readSession();
      if (!row || row.status !== 'ready') throw new IdentityError('INVALID_PASS');
      const runtime = this.runtimeOf();
      const proof = await runtime.verifier.verify(actorAccess);
      if (proof.kind !== 'session' || proof.personId !== row.person_id || proof.sessionId !== row.session_id) throw new IdentityError('INVALID_PASS');
      return new IdentityAccountProgramAttempts(
        this.slot.programStorage, runtime, this.issuerOriginOf(), () => this.nowSeconds(), this.slot.slotId,
      ).complete(actorAccess, state, code);
    });
  }

  revoke(): Promise<TIdentityReply<boolean>> {
    return IdentityReplies.capture(async () => {
      const row = await this.slot.readSession();
      if (!row) return false;
      const revoked = await this.runtimeOf().manager.revoke(row.session_id, row.person_id);
      await this.slot.deleteSessionAndLogin();
      return revoked;
    });
  }
}

/** Portable multi-slot SQL CAS browser session store backed by ISqlDatabase (VPS, Lambda, D1, Node SQLite). */
export class SqlBrowserSessionStore implements IBrowserSessionStore {
  private schemaReady: Promise<void> | null = null;

  private readonly programStorage: SqlAccountAttemptStorage;

  constructor(
    private readonly db: ISqlDatabase,
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
    private readonly options: IBrowserSessionControllerOptions = {},
  ) {
    this.programStorage = new SqlAccountAttemptStorage(db);
  }

  ensureSchema(): Promise<void> {
    this.schemaReady ??= (async () => {
      await this.db.prepare(BROWSER_SESSION_SCHEMA).run();
      await this.db.prepare(BROWSER_LOGIN_SCHEMA).run();
      await this.programStorage.ensureSchema();
    })().catch((error) => {
      this.schemaReady = null;
      throw error;
    });
    return this.schemaReady;
  }

  open(slotId: string): IBrowserSessionBinding {
    const slot = new SqlBrowserSessionSlot(this.db, slotId, () => this.ensureSchema(), this.programStorage);
    return new BrowserSessionController(slot, this.runtimeOf, this.issuerOriginOf, this.options);
  }
}

/** Pure in-memory store of browser sessions (zero host or SQL dependencies). */
export class MemoryBrowserSessionStore implements IBrowserSessionStore {
  private readonly slots = new Map<string, BrowserSessionController>();

  private readonly programStorage = new MemoryAccountAttemptStorage();

  constructor(
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
    private readonly options: IBrowserSessionControllerOptions = {},
  ) {}

  open(slotId: string): IBrowserSessionBinding {
    let held = this.slots.get(slotId);
    if (!held) {
      held = new BrowserSessionController(
        new MemoryBrowserSessionSlotStorage(slotId, this.programStorage),
        this.runtimeOf,
        this.issuerOriginOf,
        this.options,
      );
      this.slots.set(slotId, held);
    }
    return held;
  }
}

/** Trusted hosts select a private slot by exact origin and cookie; its slot ID contains no raw cookie. */
export async function browserSession(store: IBrowserSessionStore, origin: string, cookie: string): Promise<IBrowserSessionBinding> {
  if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin
    || typeof cookie !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(cookie)) throw new IdentityError('INVALID_PASS');
  const slotId = await IdentitySecrets.hash(JSON.stringify([new URL(origin).origin, cookie]));
  return store.open(slotId);
}
