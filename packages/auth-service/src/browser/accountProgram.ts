import { AccessPassPolicy, IdentityAuthorizationCodes, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { IIdentityTokens } from '@mosetta/identity';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IIdentityRuntime } from '../http/runtime';

export interface ISyncSqlAccountAttemptStorage {
  readonly sql: { exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): { toArray(): T[] } };
}

export interface IAccountAttemptRow {
  state_hash: string;
  slot_id?: string;
  person_id: string;
  session_id: string;
  client_id: string;
  redirect_uri: string;
  verifier: string | null;
  expires_at: number;
  status: 'pending' | 'uncertain' | 'consumed';
  code_hash: string | null;
}

export interface IAccountAttemptInsert {
  readonly state_hash: string;
  readonly person_id: string;
  readonly session_id: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly verifier: string;
  readonly expires_at: number;
}

/** Portable async, slot-keyed storage for interactive account program authorization attempts. */
export interface IAccountAttemptStorage {
  ensureSchema(): Promise<void>;
  countPending(slotId: string, nowSec: number): Promise<number>;
  insertAttempt(slotId: string, row: IAccountAttemptInsert): Promise<void>;
  readAttempt(slotId: string, stateHash: string): Promise<IAccountAttemptRow | null>;
  claimAttempt(slotId: string, stateHash: string, codeHash: string | null): Promise<boolean>;
  markConsumed(slotId: string, stateHash: string): Promise<void>;
}

export type TAccountAttemptStorageInput = IAccountAttemptStorage | ISyncSqlAccountAttemptStorage;

export type TAccountProgramResult = { readonly denied: true } | { readonly denied: false; readonly clientId: string; readonly issuer: string; readonly tokens: IIdentityTokens };

export const ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA = 'CREATE TABLE IF NOT EXISTS account_program_attempts ('
  + 'state_hash TEXT PRIMARY KEY, '
  + 'slot_id TEXT NOT NULL DEFAULT \'default\', '
  + 'person_id TEXT NOT NULL, '
  + 'session_id TEXT NOT NULL, '
  + 'client_id TEXT NOT NULL, '
  + 'redirect_uri TEXT NOT NULL, '
  + 'verifier TEXT, '
  + 'expires_at INTEGER NOT NULL, '
  + 'status TEXT NOT NULL, '
  + 'code_hash TEXT)';

function isSyncSqlStorage(storage: TAccountAttemptStorageInput): storage is ISyncSqlAccountAttemptStorage {
  return 'sql' in storage && typeof storage.sql?.exec === 'function';
}

/** Adapts a synchronous per-slot SQLite handle (e.g. DO ctx.storage or local SQLite) to IAccountAttemptStorage. */
export function syncAccountAttemptStorageOf(storage: ISyncSqlAccountAttemptStorage): IAccountAttemptStorage {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    storage.sql.exec(ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA);
    const cols = storage.sql.exec<{ name: string }>('PRAGMA table_info(account_program_attempts)').toArray();
    if (!cols.some((col) => col.name === 'slot_id')) {
      storage.sql.exec('ALTER TABLE account_program_attempts ADD COLUMN slot_id TEXT NOT NULL DEFAULT \'default\'');
    }
    ready = true;
  };
  ensure();
  return {
    ensureSchema: () => {
      ensure();
      return Promise.resolve();
    },
    countPending: (slotId, nowSec) => {
      ensure();
      const row = storage.sql.exec<{ n: number }>(
        'SELECT count(*) AS n FROM account_program_attempts WHERE slot_id = ? AND status = \'pending\' AND expires_at > ?',
        slotId, nowSec,
      ).toArray()[0];
      return Promise.resolve(Number(row?.n ?? 0));
    },
    insertAttempt: (slotId, row) => {
      ensure();
      storage.sql.exec(
        'INSERT INTO account_program_attempts (state_hash, slot_id, person_id, session_id, client_id, redirect_uri, verifier, expires_at, status) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending\')',
        row.state_hash, slotId, row.person_id, row.session_id, row.client_id, row.redirect_uri, row.verifier, row.expires_at,
      );
      return Promise.resolve();
    },
    readAttempt: (slotId, stateHash) => {
      ensure();
      return Promise.resolve(
        storage.sql.exec<IAccountAttemptRow>(
          'SELECT * FROM account_program_attempts WHERE slot_id = ? AND state_hash = ?',
          slotId, stateHash,
        ).toArray()[0] ?? null,
      );
    },
    claimAttempt: (slotId, stateHash, codeHash) => {
      ensure();
      const claimed = storage.sql.exec<{ state_hash: string }>(
        'UPDATE account_program_attempts SET status = \'uncertain\', verifier = NULL, code_hash = ? '
        + 'WHERE slot_id = ? AND state_hash = ? AND status = \'pending\' RETURNING state_hash',
        codeHash, slotId, stateHash,
      ).toArray();
      return Promise.resolve(claimed.length === 1);
    },
    markConsumed: (slotId, stateHash) => {
      ensure();
      storage.sql.exec(
        'UPDATE account_program_attempts SET status = \'consumed\' WHERE slot_id = ? AND state_hash = ?',
        slotId, stateHash,
      );
      return Promise.resolve();
    },
  };
}

/** Portable multi-slot SQLite storage over ISqlDatabase (D1, Node SQLite, Turso, or DO RPC). */
export class SqlAccountAttemptStorage implements IAccountAttemptStorage {
  private schemaReady: Promise<void> | null = null;

  constructor(private readonly db: ISqlDatabase) {}

  ensureSchema(): Promise<void> {
    this.schemaReady ??= (async () => {
      await this.db.prepare(ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA).run();
      await this.db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_account_program_attempts_slot ON account_program_attempts (slot_id, status, expires_at)',
      ).run();
    })().catch((error) => {
      this.schemaReady = null;
      throw error;
    });
    return this.schemaReady;
  }

  async countPending(slotId: string, nowSec: number): Promise<number> {
    await this.ensureSchema();
    const row = await this.db.prepare(
      'SELECT count(*) AS n FROM account_program_attempts WHERE slot_id = ? AND status = \'pending\' AND expires_at > ?',
    ).bind(slotId, nowSec).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async insertAttempt(slotId: string, row: IAccountAttemptInsert): Promise<void> {
    await this.ensureSchema();
    await this.db.prepare(
      'INSERT INTO account_program_attempts (state_hash, slot_id, person_id, session_id, client_id, redirect_uri, verifier, expires_at, status) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending\')',
    ).bind(
      row.state_hash, slotId, row.person_id, row.session_id, row.client_id, row.redirect_uri, row.verifier, row.expires_at,
    ).run();
  }

  async readAttempt(slotId: string, stateHash: string): Promise<IAccountAttemptRow | null> {
    await this.ensureSchema();
    return this.db.prepare(
      'SELECT * FROM account_program_attempts WHERE slot_id = ? AND state_hash = ?',
    ).bind(slotId, stateHash).first<IAccountAttemptRow>();
  }

  async claimAttempt(slotId: string, stateHash: string, codeHash: string | null): Promise<boolean> {
    await this.ensureSchema();
    const claimed = await this.db.prepare(
      'UPDATE account_program_attempts SET status = \'uncertain\', verifier = NULL, code_hash = ? '
      + 'WHERE slot_id = ? AND state_hash = ? AND status = \'pending\' RETURNING state_hash',
    ).bind(codeHash, slotId, stateHash).first<{ state_hash: string }>();
    return claimed !== null;
  }

  async markConsumed(slotId: string, stateHash: string): Promise<void> {
    await this.ensureSchema();
    await this.db.prepare(
      'UPDATE account_program_attempts SET status = \'consumed\' WHERE slot_id = ? AND state_hash = ?',
    ).bind(slotId, stateHash).run();
  }
}

/** Pure in-memory slot-keyed storage for tests and local runs. */
export class MemoryAccountAttemptStorage implements IAccountAttemptStorage {
  private readonly rows = new Map<string, IAccountAttemptRow>();

  ensureSchema(): Promise<void> {
    return Promise.resolve();
  }

  countPending(slotId: string, nowSec: number): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.slot_id === slotId && row.status === 'pending' && row.expires_at > nowSec) count += 1;
    }
    return Promise.resolve(count);
  }

  insertAttempt(slotId: string, row: IAccountAttemptInsert): Promise<void> {
    this.rows.set(`${slotId}:${row.state_hash}`, {
      ...row,
      slot_id: slotId,
      status: 'pending',
      code_hash: null,
    });
    return Promise.resolve();
  }

  readAttempt(slotId: string, stateHash: string): Promise<IAccountAttemptRow | null> {
    const found = this.rows.get(`${slotId}:${stateHash}`);
    return Promise.resolve(found ? { ...found } : null);
  }

  claimAttempt(slotId: string, stateHash: string, codeHash: string | null): Promise<boolean> {
    const key = `${slotId}:${stateHash}`;
    const found = this.rows.get(key);
    if (!found || found.status !== 'pending') return Promise.resolve(false);
    this.rows.set(key, { ...found, status: 'uncertain', verifier: null, code_hash: codeHash });
    return Promise.resolve(true);
  }

  markConsumed(slotId: string, stateHash: string): Promise<void> {
    const key = `${slotId}:${stateHash}`;
    const found = this.rows.get(key);
    if (found) this.rows.set(key, { ...found, status: 'consumed' });
    return Promise.resolve();
  }
}

/** Stateless, slot-keyed account program authorization attempts with SQL CAS single-use barrier. */
export class IdentityAccountProgramAttempts {
  private readonly storage: IAccountAttemptStorage;

  constructor(
    storage: TAccountAttemptStorageInput,
    private readonly runtime: IIdentityRuntime,
    private readonly origin: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly slotId = 'default',
  ) {
    if (new URL(origin).origin !== origin) throw new IdentityError('INVALID_CONFIG');
    this.storage = isSyncSqlStorage(storage) ? syncAccountAttemptStorageOf(storage) : storage;
  }

  private async actor(token: string) {
    const proof = await this.runtime.verifier.verify(token);
    if (proof.kind !== 'session') throw new IdentityError('FORBIDDEN');
    await this.runtime.identity.read(proof);
    return proof;
  }

  /** Every concurrent tab gets independent state/PKCE without holding a lock across awaits. */
  async prepare(token: string, label: string): Promise<{ authorizationUrl: string }> {
    if (!AccessPassPolicy.text(label, 160)) throw new IdentityError('INVALID_REQUEST');
    await this.storage.ensureSchema();
    const actor = await this.actor(token);
    const active = await this.storage.countPending(this.slotId, this.now());
    if (active >= 16) throw new IdentityError('INVALID_REQUEST');
    const verifier = IdentitySecrets.random(), state = IdentitySecrets.random();
    const redirectUri = this.origin + '/account/program/callback';
    const client = await this.runtime.clients.register({ name: label, redirectUris: [redirectUri] });
    const request = await this.runtime.authorization.programRequest({ clientId: client.id, redirectUri,
      challenge: await IdentityAuthorizationCodes.challenge(verifier), state });
    await this.storage.insertAttempt(this.slotId, {
      state_hash: await IdentitySecrets.hash(state),
      person_id: actor.personId,
      session_id: actor.sessionId,
      client_id: client.id,
      redirect_uri: redirectUri,
      verifier,
      expires_at: request.expiresAt,
    });
    return { authorizationUrl: this.origin + '/authorize?request=' + encodeURIComponent(request.nonce) };
  }

  async complete(token: string, state: string, code: string | null): Promise<TAccountProgramResult> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || code !== null && !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new IdentityError('INVALID_PASS');
    await this.storage.ensureSchema();
    const actor = await this.actor(token), stateHash = await IdentitySecrets.hash(state);
    const row = await this.storage.readAttempt(this.slotId, stateHash);
    if (!row || row.person_id !== actor.personId || row.session_id !== actor.sessionId || row.expires_at <= this.now()) throw new IdentityError('INVALID_PASS');
    if (row.status !== 'pending' || !row.verifier) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const verifier = row.verifier;
    if (code !== null && !await this.runtime.codes.programBinding(code, row.client_id, row.redirect_uri, await IdentityAuthorizationCodes.challenge(verifier))) throw new IdentityError('INVALID_PASS');
    if (row.expires_at <= this.now()) throw new IdentityError('INVALID_PASS');
    // Durable CAS barrier before the one exchange. Unknown response/restart must not retry it.
    const claimed = await this.storage.claimAttempt(
      this.slotId,
      stateHash,
      code === null ? null : await IdentitySecrets.hash(code),
    );
    if (!claimed) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (code === null) {
      await this.storage.markConsumed(this.slotId, stateHash);
      return { denied: true };
    }
    const tokens = await this.runtime.programs.exchange({ code, clientId: row.client_id, redirectUri: row.redirect_uri, verifier });
    const proof = await this.runtime.verifier.verify(tokens.accessToken);
    const status = await this.runtime.identity.read(proof);
    if (proof.kind !== 'program' || proof.personId !== actor.personId || tokens.sessionId !== proof.sessionId || tokens.expiresAt !== proof.expiresAt
      || status.session.clientId !== row.client_id || tokens.sessionExpiresAt !== status.session.expiresAt) throw new IdentityError('IDENTITY_UNAVAILABLE');
    // Revoking the global session while exchange/signing was in flight cannot reveal a new secret.
    const still = await this.actor(token);
    if (still.personId !== actor.personId || still.sessionId !== actor.sessionId) throw new IdentityError('INVALID_PASS');
    await this.storage.markConsumed(this.slotId, stateHash);
    // Tokens are not persisted here. Even a lost final HTTP reply does not reveal them again.
    return { denied: false, clientId: row.client_id, issuer: this.origin, tokens };
  }
}
