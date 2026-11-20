import { IdentityAuthorizationCodes, IdentityError, IdentityRedirects, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityTokens } from '@mosetta/identity';
import { IdentityReplies } from '../transport/transport';
import type { IBrowserLoginComplete, IBrowserLoginInput, IBrowserLoginPrepared, TIdentityReply } from '../transport/transport';
import type { IIdentityRuntime } from '../http/runtime';
import { IdentityAccountProgramAttempts } from './accountProgram';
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

export interface IBrowserSessionNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): IBrowserSessionBinding;
}

export interface IBrowserSessionRow {
  access: string;
  refresh: string;
  person_id: string;
  session_id: string;
  access_expires: number;
  session_expires: number;
  status: 'ready' | 'uncertain';
}

export interface IBrowserLoginRow {
  origin: string;
  verifier: string | null;
  state_hash: string;
  return_to: string;
  expires_at: number;
  status: 'pending' | 'uncertain' | 'complete';
  code_hash: string | null;
}

/** Portable storage adapter for one browser cookie slot (Cloudflare DO SQLite, local SQLite, or in-memory). */
export interface IBrowserSessionSlotStorage {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  readSession(): IBrowserSessionRow | null;
  writeSession(row: IBrowserSessionRow): void;
  markSessionUncertain(): void;
  deleteSession(): void;
  readLogin(): IBrowserLoginRow | null;
  writeLogin(row: IBrowserLoginRow): void;
  markLoginUncertain(codeHash: string): void;
  completeLoginAndWriteSession(row: IBrowserSessionRow): void;
  deleteLogin(): void;
  readonly programStorage?: IAccountAttemptStorage;
}

/** Portable SQLite-backed slot storage compatible with Cloudflare Durable Object ctx.storage. */
export class SqlBrowserSessionSlotStorage implements IBrowserSessionSlotStorage {
  readonly programStorage: IAccountAttemptStorage;

  constructor(
    private readonly storage: {
      sql: { exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): { toArray(): T[] } };
      transactionSync(fn: () => void): void;
    },
    private readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {
    this.programStorage = storage;
    this.storage.sql.exec('CREATE TABLE IF NOT EXISTS browser_session (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), '
      + 'access TEXT NOT NULL, refresh TEXT NOT NULL, person_id TEXT NOT NULL, session_id TEXT NOT NULL, '
      + 'access_expires INTEGER NOT NULL, session_expires INTEGER NOT NULL, status TEXT NOT NULL)');
    this.storage.sql.exec('CREATE TABLE IF NOT EXISTS browser_login (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), '
      + 'origin TEXT NOT NULL, verifier TEXT, state_hash TEXT NOT NULL, return_to TEXT NOT NULL, expires_at INTEGER NOT NULL, '
      + 'status TEXT NOT NULL, code_hash TEXT)');
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.exclusive(fn);
  }

  readSession(): IBrowserSessionRow | null {
    return this.storage.sql.exec<IBrowserSessionRow>('SELECT * FROM browser_session WHERE singleton = 1').toArray()[0] ?? null;
  }

  writeSession(row: IBrowserSessionRow): void {
    this.storage.sql.exec('INSERT OR REPLACE INTO browser_session '
      + '(singleton, access, refresh, person_id, session_id, access_expires, session_expires, status) VALUES (1, ?, ?, ?, ?, ?, ?, ?)',
    row.access, row.refresh, row.person_id, row.session_id, row.access_expires, row.session_expires, row.status);
  }

  markSessionUncertain(): void {
    this.storage.sql.exec('UPDATE browser_session SET status = \'uncertain\' WHERE singleton = 1');
  }

  deleteSession(): void {
    this.storage.sql.exec('DELETE FROM browser_session');
  }

  readLogin(): IBrowserLoginRow | null {
    return this.storage.sql.exec<IBrowserLoginRow>('SELECT * FROM browser_login WHERE singleton = 1').toArray()[0] ?? null;
  }

  writeLogin(row: IBrowserLoginRow): void {
    this.storage.sql.exec('INSERT INTO browser_login (singleton, origin, verifier, state_hash, return_to, expires_at, status) VALUES (1, ?, ?, ?, ?, ?, ?)',
      row.origin, row.verifier, row.state_hash, row.return_to, row.expires_at, row.status);
  }

  markLoginUncertain(codeHash: string): void {
    this.storage.sql.exec('UPDATE browser_login SET status = \'uncertain\', code_hash = ? WHERE singleton = 1', codeHash);
  }

  completeLoginAndWriteSession(row: IBrowserSessionRow): void {
    this.storage.transactionSync(() => {
      this.writeSession(row);
      this.storage.sql.exec('UPDATE browser_login SET status = \'complete\', verifier = NULL WHERE singleton = 1');
    });
  }

  deleteLogin(): void {
    this.storage.sql.exec('DELETE FROM browser_login');
  }
}

/** Portable in-memory slot storage for local runs, VPS/Node testing, and pure unit tests. */
export class MemoryBrowserSessionSlotStorage implements IBrowserSessionSlotStorage {
  private sessionRow: IBrowserSessionRow | null = null;

  private loginRow: IBrowserLoginRow | null = null;

  private queue: Promise<unknown> = Promise.resolve();

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  readSession(): IBrowserSessionRow | null {
    return this.sessionRow ? { ...this.sessionRow } : null;
  }

  writeSession(row: IBrowserSessionRow): void {
    this.sessionRow = { ...row };
  }

  markSessionUncertain(): void {
    if (this.sessionRow) this.sessionRow = { ...this.sessionRow, status: 'uncertain' };
  }

  deleteSession(): void {
    this.sessionRow = null;
  }

  readLogin(): IBrowserLoginRow | null {
    return this.loginRow ? { ...this.loginRow } : null;
  }

  writeLogin(row: IBrowserLoginRow): void {
    this.loginRow = { ...row };
  }

  markLoginUncertain(codeHash: string): void {
    if (this.loginRow) this.loginRow = { ...this.loginRow, status: 'uncertain', code_hash: codeHash };
  }

  completeLoginAndWriteSession(row: IBrowserSessionRow): void {
    this.writeSession(row);
    if (this.loginRow) this.loginRow = { ...this.loginRow, status: 'complete', verifier: null };
  }

  deleteLogin(): void {
    this.loginRow = null;
  }
}

/** Portable browser-session state machine shared across Cloudflare DOs, VPS, and tests. */
export class BrowserSessionController implements IBrowserSessionBinding {
  constructor(
    private readonly slot: IBrowserSessionSlotStorage,
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
  ) {}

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

  private sessionRowFor(tokens: IIdentityTokens, personId: string): IBrowserSessionRow {
    return {
      access: tokens.accessToken,
      refresh: tokens.refreshToken,
      person_id: personId,
      session_id: tokens.sessionId,
      access_expires: tokens.expiresAt,
      session_expires: tokens.sessionExpiresAt,
      status: 'ready',
    };
  }

  prepare(input: IBrowserLoginInput): Promise<TIdentityReply<IBrowserLoginPrepared>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['origin', 'projectId', 'returnTo'].includes(key))
        || !IdentityRedirects.valid(input.origin) || new URL(input.origin).origin !== input.origin
        || typeof input.returnTo !== 'string' || input.returnTo.length > 4096) throw new IdentityError('INVALID_REQUEST');
      const back = new URL(input.returnTo, input.origin);
      if (back.origin !== input.origin || back.pathname.startsWith('/__mosetta__/identity/')) throw new IdentityError('INVALID_REQUEST');
      if (this.slot.readSession() || this.slot.readLogin()) throw new IdentityError('INVALID_REQUEST');
      const verifier = IdentitySecrets.random();
      const state = IdentitySecrets.random();
      const prepared = await this.runtimeOf().authorization.browserRequest({
        origin: input.origin,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        challenge: await IdentityAuthorizationCodes.challenge(verifier),
        state,
      });
      this.slot.writeLogin({
        origin: input.origin,
        verifier,
        state_hash: await IdentitySecrets.hash(state),
        return_to: back.pathname + back.search + back.hash,
        expires_at: prepared.expiresAt,
        status: 'pending',
        code_hash: null,
      });
      return { ...prepared, state };
    }));
  }

  complete(state: string, code: string): Promise<TIdentityReply<IBrowserLoginComplete>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state) || typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new IdentityError('INVALID_PASS');
      const row = this.slot.readLogin();
      if (!row || row.expires_at <= Math.floor(Date.now() / 1000) || row.state_hash !== await IdentitySecrets.hash(state)) throw new IdentityError('INVALID_PASS');
      const codeHash = await IdentitySecrets.hash(code);
      if (row.status === 'complete') {
        const session = this.slot.readSession();
        if (row.code_hash !== codeHash || !session) throw new IdentityError('INVALID_PASS');
        const runtime = this.runtimeOf();
        await runtime.identity.read(await runtime.verifier.verify(session.access));
        return { returnTo: row.return_to, sessionExpiresAt: session.session_expires };
      }
      if (row.status !== 'pending' || !row.verifier) throw new IdentityError('IDENTITY_UNAVAILABLE');
      this.slot.markLoginUncertain(codeHash);
      const runtime = this.runtimeOf();
      const tokens = await runtime.exchange.browser({
        code,
        clientId: 'browser:' + row.origin,
        redirectUri: row.origin + '/__mosetta__/identity/callback',
        verifier: row.verifier,
      });
      const proof = await this.verified(tokens, runtime);
      this.slot.completeLoginAndWriteSession(this.sessionRowFor(tokens, proof.personId));
      return { returnTo: row.return_to, sessionExpiresAt: tokens.sessionExpiresAt };
    }));
  }

  install(tokens: IIdentityTokens): Promise<TIdentityReply<void>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      if (this.slot.readSession()) throw new IdentityError('INVALID_ISSUANCE');
      const proof = await this.verified(tokens, this.runtimeOf());
      this.slot.writeSession(this.sessionRowFor(tokens, proof.personId));
    }));
  }

  access(): Promise<TIdentityReply<string>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      const row = this.slot.readSession();
      const now = Math.floor(Date.now() / 1000);
      if (!row || row.session_expires <= now) throw new IdentityError('INVALID_PASS');
      if (row.status !== 'ready') throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (row.access_expires > now + 15) return row.access;
      // Persist before sending: a lost response or object restart must never retry the old refresh.
      this.slot.markSessionUncertain();
      const runtime = this.runtimeOf();
      try {
        const next = await runtime.service.refresh(row.refresh);
        const proof = await this.verified(next, runtime, row);
        this.slot.writeSession(this.sessionRowFor(next, proof.personId));
        return next.accessToken;
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'INVALID_PASS') this.slot.deleteSession();
        throw error;
      }
    }));
  }

  prepareProgram(label: string, actorAccess: string): Promise<TIdentityReply<{ authorizationUrl: string }>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      if (!this.slot.programStorage) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const row = this.slot.readSession();
      if (!row || row.status !== 'ready') throw new IdentityError('INVALID_PASS');
      const runtime = this.runtimeOf();
      const proof = await runtime.verifier.verify(actorAccess);
      if (proof.kind !== 'session' || proof.personId !== row.person_id || proof.sessionId !== row.session_id) throw new IdentityError('INVALID_PASS');
      return new IdentityAccountProgramAttempts(this.slot.programStorage, runtime, this.issuerOriginOf()).prepare(actorAccess, label);
    }));
  }

  completeProgram(state: string, code: string | null, actorAccess: string): Promise<TIdentityReply<TAccountProgramResult>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      if (!this.slot.programStorage) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const row = this.slot.readSession();
      if (!row || row.status !== 'ready') throw new IdentityError('INVALID_PASS');
      const runtime = this.runtimeOf();
      const proof = await runtime.verifier.verify(actorAccess);
      if (proof.kind !== 'session' || proof.personId !== row.person_id || proof.sessionId !== row.session_id) throw new IdentityError('INVALID_PASS');
      return new IdentityAccountProgramAttempts(this.slot.programStorage, runtime, this.issuerOriginOf()).complete(actorAccess, state, code);
    }));
  }

  revoke(): Promise<TIdentityReply<boolean>> {
    return this.slot.runExclusive(() => IdentityReplies.capture(async () => {
      const row = this.slot.readSession();
      if (!row) return false;
      const revoked = await this.runtimeOf().manager.revoke(row.session_id, row.person_id);
      this.slot.deleteSession();
      this.slot.deleteLogin();
      return revoked;
    }));
  }
}

/** Pure in-memory namespace of browser sessions (zero Cloudflare dependencies). */
export class MemoryBrowserSessionNamespace implements IBrowserSessionNamespace {
  private readonly slots = new Map<string, BrowserSessionController>();

  constructor(
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
  ) {}

  idFromName(name: string): string {
    return name;
  }

  get(id: unknown): IBrowserSessionBinding {
    const key = String(id);
    let held = this.slots.get(key);
    if (!held) {
      held = new BrowserSessionController(new MemoryBrowserSessionSlotStorage(), this.runtimeOf, this.issuerOriginOf);
      this.slots.set(key, held);
    }
    return held;
  }
}

/** Trusted hosts select a private object by exact origin and cookie; its name contains no raw cookie. */
export async function browserSession(namespace: IBrowserSessionNamespace, origin: string, cookie: string): Promise<IBrowserSessionBinding> {
  if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin
    || typeof cookie !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(cookie)) throw new IdentityError('INVALID_PASS');
  const id = await IdentitySecrets.hash(JSON.stringify([new URL(origin).origin, cookie]));
  return namespace.get(namespace.idFromName(id));
}
