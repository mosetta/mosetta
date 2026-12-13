import type { ISqlDatabase } from '@mosetta/tenancy';
import { BackupConfigError } from './errors';
import { sha256Hex } from './siteArchiveFormat';
import type { ISiteArchiveBucket, ISiteArchiveObjectWrite } from './siteArchiveObjects';

const windowSize = 6;

export async function archiveObjectWaves<T, R>(items: readonly T[], operation: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += windowSize) {
    results.push(...await Promise.all(items.slice(offset, offset + windowSize).map(operation)));
  }
  return results;
}

/** Coordinates immutable import writers through the registry, including on stores with weak PUT conditions. */
export class SiteArchiveWrites {
  constructor(private readonly db: ISqlDatabase, private readonly store: ISiteArchiveBucket) {}

  async putMany(files: readonly ISiteArchiveObjectWrite[]): Promise<string[]> {
    if (!files.length) return [];
    const checked = await archiveObjectWaves(files, async (file) => {
      const digest = sha256Hex(file.bytes);
      const current = await this.store.getBytes(file.bucket, file.key);
      if (current && sha256Hex(current.bytes) !== digest) this.conflict();
      return { file, current, digest };
    });
    const claims = checked.map(({ file: { bucket, key }, digest }) => ({ bucket, key, digest }));
    // A conflicting claim makes the whole insert a no-op. Reservations survive an ambiguous
    // object-store acknowledgement and any retry must bring the same bytes.
    const claimed = await this.db.prepare(`WITH wanted AS (
        SELECT value->>'$.bucket' AS bucket,value->>'$.key' AS object_key,value->>'$.digest' AS sha256 FROM json_each(?)
      )
      INSERT INTO site_archive_object_digests(bucket,object_key,sha256)
      SELECT bucket,object_key,sha256 FROM wanted WHERE NOT EXISTS (
        SELECT 1 FROM wanted JOIN site_archive_object_digests d USING(bucket,object_key)
        WHERE d.sha256<>wanted.sha256
      ) ON CONFLICT(bucket,object_key) DO UPDATE SET sha256=excluded.sha256
      RETURNING sha256`).bind(JSON.stringify(claims)).all<{ sha256: string }>();
    if (claimed.results.length !== claims.length) this.conflict();
    return archiveObjectWaves(checked, async ({ file, current }) => current?.etag ?? this.store.putSiteFile(file));
  }

  private conflict(): never {
    throw new BackupConfigError('Site archive conflicts with an existing target object', { status: 409 });
  }
}
