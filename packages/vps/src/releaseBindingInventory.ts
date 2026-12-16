import type { IGcBindingInventory, IGcObjectInfo } from '@mosetta/host-platform';
import type { IStoreConnector } from '@mosetta/stores';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { VpsStorageError } from './errors';
import { isReleaseBinding } from './mutableObjectKeys.mjs';
import type { IVpsResolvedConfig } from './vpsTypes';

type TConfig = Pick<IVpsResolvedConfig, 'codeBucket' | 'codePrivateBucket' | 's3ProviderEndpoint' | 's3InternalEndpoint' | 's3PublicEndpoint' | 's3Credentials'>;
interface IRow {
  bucket: string;
  key: string;
  generation: string;
  size: number | null;
  modified: number;
  etag: string | null;
}

const NOW_MS = 'CAST((julianday(\'now\') - 2440587.5) * 86400000 AS INTEGER)';
const PATTERN = '\'projects/*/releases/bindings/*\'';

function trigger(event: 'INSERT' | 'UPDATE'): string {
  return `CREATE TRIGGER IF NOT EXISTS vps_binding_clock_${event} AFTER ${event} ON vps_mutable_objects
    WHEN NEW.object_key GLOB ${PATTERN}
    BEGIN
      INSERT INTO vps_binding_clock(bucket, object_key, modified, generation)
        VALUES(NEW.bucket, NEW.object_key, ${NOW_MS}, hex(randomblob(16)))
      ON CONFLICT(bucket, object_key) DO UPDATE SET modified=excluded.modified, generation=excluded.generation;
    END`;
}

/** Install beside the primary CAS table. A pre-existing claim starts its clock only once. */
export async function initializeBindingClock(db: ISqlDatabase): Promise<void> {
  const schema = [
    `CREATE TABLE IF NOT EXISTS vps_binding_clock (
      bucket TEXT NOT NULL, object_key TEXT NOT NULL, modified INTEGER NOT NULL, generation TEXT NOT NULL,
      PRIMARY KEY(bucket, object_key)
    ) WITHOUT ROWID`,
    trigger('INSERT'), trigger('UPDATE'),
    `INSERT OR IGNORE INTO vps_binding_clock(bucket, object_key, modified, generation)
       SELECT bucket, object_key, ${NOW_MS}, hex(randomblob(16)) FROM vps_mutable_objects WHERE object_key GLOB ${PATTERN}`,
  ];
  await db.batch(schema.map((query) => db.prepare(query)));
}

const normalize = (endpoint: string): string => endpoint.replace(/\/+$/, '');

/** The primary, including its tombstones, takes precedence over a stale S3 listing. */
export class ReleaseBindingInventory implements IGcBindingInventory {
  private readonly projects = new Map<string, Map<string, IRow>>();

  private readonly pending = new Set<string>();

  private constructor(private readonly db: ISqlDatabase, private readonly cfg: TConfig) {}

  static async read(db: ISqlDatabase, cfg: TConfig): Promise<ReleaseBindingInventory> {
    const inventory = new ReleaseBindingInventory(db, cfg);
    const rows = await db.prepare(`SELECT c.bucket, c.object_key AS key, c.modified, c.generation, length(m.body) AS size, m.etag
      FROM vps_binding_clock c JOIN vps_mutable_objects m USING(bucket, object_key)
      WHERE c.bucket IN (?, ?)`).bind(cfg.codeBucket, cfg.codePrivateBucket).all<IRow>();
    for (const row of rows.results) {
      if (!isReleaseBinding(row.key)) continue;
      const prefix = row.key.slice(0, row.key.indexOf('/', 'projects/'.length) + 1);
      const owner = row.bucket + '/' + prefix;
      const entries = inventory.projects.get(owner) ?? new Map<string, IRow>();
      entries.set(row.key.slice(prefix.length), row);
      inventory.projects.set(owner, entries);
    }
    return inventory;
  }

  private entries(provider: IStoreConnector): ReadonlyMap<string, IRow> | undefined {
    const conn = provider.connector;
    if (conn.transport !== 's3' || provider.intent !== 'read-write') return;
    if (provider.store !== 'public-code' && provider.store !== 'private-code') return;
    if (conn.bucket !== (provider.store === 'public-code' ? this.cfg.codeBucket : this.cfg.codePrivateBucket)) return;
    const endpoints = [this.cfg.s3InternalEndpoint, this.cfg.s3PublicEndpoint, this.cfg.s3ProviderEndpoint];
    if (!endpoints.some((endpoint) => endpoint && normalize(endpoint) === normalize(conn.endpoint))) return;
    if (!conn.credentials || conn.credentials.accessKeyId !== this.cfg.s3Credentials?.accessKeyId
      || conn.credentials.secretAccessKey !== this.cfg.s3Credentials.secretAccessKey) throw new VpsStorageError('Untrusted binding inventory provider');
    return this.projects.get(conn.bucket + '/' + conn.prefix);
  }

  merge(provider: IStoreConnector, objects: readonly IGcObjectInfo[]): readonly IGcObjectInfo[] {
    const entries = this.entries(provider);
    if (!entries) return objects;
    const out = objects.filter((obj) => !entries.has(obj.key));
    for (const [key, row] of entries) {
      if (row.size !== null && row.etag) out.push({ key, size: row.size, etag: row.etag, lastModifiedMs: row.modified });
    }
    return out;
  }

  deferDelete(provider: IStoreConnector, key: string): boolean {
    const row = this.entries(provider)?.get(key);
    if (!row || row.size === null) return false;
    this.pending.add(row.generation);
    return true;
  }

  /** One primary statement after all artifact deletions. The generation also fences identical re-creates. */
  async flush(): Promise<void> {
    if (!this.pending.size) return;
    const result = await this.db.prepare(`WITH candidates AS MATERIALIZED (
        SELECT bucket, object_key FROM vps_binding_clock WHERE generation IN (SELECT value FROM json_each(?))
      )
      UPDATE vps_mutable_objects SET body=NULL, etag=NULL, content_type=NULL, cache_control=NULL
      WHERE (bucket,object_key) IN (SELECT bucket,object_key FROM candidates)
        AND (SELECT count(*) FROM candidates)=?`).bind(JSON.stringify([...this.pending]), this.pending.size).run();
    if (result.meta.changes !== this.pending.size) throw new VpsStorageError('A release binding changed during collection');
    this.pending.clear();
  }
}
