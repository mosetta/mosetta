import type { ISqlDatabase } from '@mosetta/tenancy';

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

export function isSyncSqlStorage(storage: TAccountAttemptStorageInput): storage is ISyncSqlAccountAttemptStorage {
  return 'sql' in storage && typeof storage.sql?.exec === 'function';
}

/** Synchronous per-slot SQLite adapter implementing `IAccountAttemptStorage`. */
export class SyncSqlAccountAttemptStorage implements IAccountAttemptStorage {
  private ready = false;

  constructor(private readonly storage: ISyncSqlAccountAttemptStorage) {
    this.ensureSync();
  }

  private ensureSync(): void {
    if (this.ready) return;
    this.storage.sql.exec(ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA);
    const cols = this.storage.sql.exec<{ name: string }>('PRAGMA table_info(account_program_attempts)').toArray();
    if (!cols.some((col) => col.name === 'slot_id')) {
      this.storage.sql.exec('ALTER TABLE account_program_attempts ADD COLUMN slot_id TEXT NOT NULL DEFAULT \'default\'');
    }
    this.ready = true;
  }

  ensureSchema(): Promise<void> {
    this.ensureSync();
    return Promise.resolve();
  }

  countPending(slotId: string, nowSec: number): Promise<number> {
    this.ensureSync();
    const row = this.storage.sql.exec<{ n: number }>(
      'SELECT count(*) AS n FROM account_program_attempts WHERE slot_id = ? AND status = \'pending\' AND expires_at > ?',
      slotId, nowSec,
    ).toArray()[0];
    return Promise.resolve(Number(row?.n ?? 0));
  }

  insertAttempt(slotId: string, row: IAccountAttemptInsert): Promise<void> {
    this.ensureSync();
    this.storage.sql.exec(
      'INSERT INTO account_program_attempts (state_hash, slot_id, person_id, session_id, client_id, redirect_uri, verifier, expires_at, status) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending\')',
      row.state_hash, slotId, row.person_id, row.session_id, row.client_id, row.redirect_uri, row.verifier, row.expires_at,
    );
    return Promise.resolve();
  }

  readAttempt(slotId: string, stateHash: string): Promise<IAccountAttemptRow | null> {
    this.ensureSync();
    return Promise.resolve(
      this.storage.sql.exec<IAccountAttemptRow>(
        'SELECT * FROM account_program_attempts WHERE slot_id = ? AND state_hash = ?',
        slotId, stateHash,
      ).toArray()[0] ?? null,
    );
  }

  claimAttempt(slotId: string, stateHash: string, codeHash: string | null): Promise<boolean> {
    this.ensureSync();
    const claimed = this.storage.sql.exec<{ state_hash: string }>(
      'UPDATE account_program_attempts SET status = \'uncertain\', verifier = NULL, code_hash = ? '
      + 'WHERE slot_id = ? AND state_hash = ? AND status = \'pending\' RETURNING state_hash',
      codeHash, slotId, stateHash,
    ).toArray();
    return Promise.resolve(claimed.length === 1);
  }

  markConsumed(slotId: string, stateHash: string): Promise<void> {
    this.ensureSync();
    this.storage.sql.exec(
      'UPDATE account_program_attempts SET status = \'consumed\' WHERE slot_id = ? AND state_hash = ?',
      slotId, stateHash,
    );
    return Promise.resolve();
  }
}

/** @deprecated Use `new SyncSqlAccountAttemptStorage(storage)` instead. */
export function syncAccountAttemptStorageOf(storage: ISyncSqlAccountAttemptStorage): IAccountAttemptStorage {
  return new SyncSqlAccountAttemptStorage(storage);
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
    })().catch((error: unknown) => {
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
