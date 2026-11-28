import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { PROJECT_IO_SQL_NOW as RESOURCE_SQL_NOW } from '@mosetta/tenancy';
import type { IProjectIoLease, ISqlDatabase } from '@mosetta/tenancy';
import type { IInstallation, IInstallations } from './protocol';

/** Explicit private INTERNAL migration. Primary and business DATABASE never run this schema. */
export const SERVICE_IO_INTERNAL_MIGRATIONS = [{
  name: 'root_service_io_0001',
  sql: `
CREATE TABLE IF NOT EXISTS mosetta_installations(id TEXT PRIMARY KEY,key_hash TEXT NOT NULL,consumer TEXT NOT NULL,brand TEXT NOT NULL,version TEXT NOT NULL,grant_list TEXT NOT NULL,person TEXT,status TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE root_service_io_receipts(operation_id TEXT PRIMARY KEY,installation_id TEXT NOT NULL,command_digest TEXT NOT NULL,command TEXT NOT NULL);
CREATE TABLE root_service_io_assert(required INTEGER NOT NULL);
`,
}];

export interface IServiceInternalIo {
  /** One fresh primary claim per actual INTERNAL primitive; no frozen mayChange flag. */
  step<T>(digest: string, send: (lease: IProjectIoLease) => Promise<T>): Promise<T>;
}

interface IInstallationRow {
  readonly id: string;
  readonly key_hash: string;
  readonly consumer: string;
  readonly brand: string;
  readonly version: string;
  readonly grant_list: string;
  readonly person: string | null;
  readonly status: string;
  readonly created_at: string;
}

const ALLOWED_STATUSES = new Set(['active', 'revoked', 'removed']);

function decodeInstallation(row: IInstallationRow): IInstallation {
  return {
    id: row.id,
    keyHash: row.key_hash,
    consumer: row.consumer,
    brand: row.brand,
    version: row.version,
    grant: JSON.parse(row.grant_list) as string[],
    person: row.person === null ? null : JSON.parse(row.person) as IInstallation['person'],
    status: row.status,
    createdAt: row.created_at,
  };
}

/** Event-local actual-project INTERNAL adapter; only the host's domain methods are exposed. */
export class GuardedServiceInstallations implements IInstallations {
  private readonly observed = new Map<string, IInstallation>();

  constructor(private readonly db: ISqlDatabase, private readonly io: IServiceInternalIo) {}

  async byId(id: string): Promise<IInstallation | null> {
    const row = await this.db.prepare('SELECT * FROM mosetta_installations WHERE id=?').bind(id).first<IInstallationRow>();
    const found = row ? decodeInstallation(row) : null;
    if (found) this.observed.set(id, found);
    return found;
  }

  async list(): Promise<IInstallation[]> {
    const { results } = await this.db
      .prepare('SELECT * FROM mosetta_installations ORDER BY created_at DESC LIMIT 500')
      .all<IInstallationRow>();
    return results.map((row) => {
      const found = decodeInstallation(row);
      this.observed.set(found.id, found);
      return found;
    });
  }

  async create(input: IInstallation): Promise<void> {
    const held = structuredClone(input);
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify(['service.install', held]));
    const operationId = crypto.randomUUID();
    await this.io.step(digest, async (lease) => {
      lease.checkpoint();
      await this.db.batch([
        this.db.prepare(
          `INSERT INTO root_service_io_receipts(operation_id,installation_id,command_digest,command) SELECT ?,?,?,'create' WHERE ?>${RESOURCE_SQL_NOW} AND NOT EXISTS(SELECT 1 FROM mosetta_installations WHERE id=?)`,
        ).bind(operationId, held.id, digest, lease.deadlineMs, held.id),
        this.db.prepare('INSERT INTO root_service_io_assert(required) SELECT NULL WHERE changes()<>1'),
        this.db.prepare(
          `INSERT INTO mosetta_installations(id,key_hash,consumer,brand,version,grant_list,person,status,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE ?>${RESOURCE_SQL_NOW}`,
        ).bind(
          held.id,
          held.keyHash,
          held.consumer,
          held.brand,
          held.version,
          JSON.stringify(held.grant),
          held.person === null ? null : JSON.stringify(held.person),
          held.status,
          held.createdAt,
          lease.deadlineMs,
        ),
        this.db.prepare('INSERT INTO root_service_io_assert(required) SELECT NULL WHERE changes()<>1'),
      ]);
      lease.checkpoint();
    });
    this.observed.set(held.id, held);
  }

  async setStatus(id: string, status: string): Promise<void> {
    const held = this.observed.get(id) ?? await this.byId(id);
    if (!held || !ALLOWED_STATUSES.has(status)) throw new IdentityError('FORBIDDEN');
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify(['service.status', held, status]));
    const operationId = crypto.randomUUID();
    await this.io.step(digest, async (lease) => {
      lease.checkpoint();
      await this.db.batch([
        this.db.prepare(
          `INSERT INTO root_service_io_receipts(operation_id,installation_id,command_digest,command) SELECT ?,?,?,'status' WHERE ?>${RESOURCE_SQL_NOW} AND EXISTS(SELECT 1 FROM mosetta_installations WHERE id=? AND key_hash=? AND status=?)`,
        ).bind(operationId, id, digest, lease.deadlineMs, id, held.keyHash, held.status),
        this.db.prepare('INSERT INTO root_service_io_assert(required) SELECT NULL WHERE changes()<>1'),
        this.db.prepare(
          `UPDATE mosetta_installations SET status=? WHERE id=? AND key_hash=? AND status=? AND ?>${RESOURCE_SQL_NOW}`,
        ).bind(status, id, held.keyHash, held.status, lease.deadlineMs),
        this.db.prepare('INSERT INTO root_service_io_assert(required) SELECT NULL WHERE changes()<>1'),
      ]);
      lease.checkpoint();
    });
    this.observed.set(id, { ...held, status });
  }
}
