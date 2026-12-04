import type { ISqlDatabase } from '@mosetta/sqlite-http';
import { BackupConfigError } from './errors';
import { sha256Hex } from './manifest';
import type { IS3SiteFile, S3BackupBucketClient } from './s3BucketClient';

/** Coordinates import writers through the primary registry, including on stores with weak PUT conditions. */
export class SiteArchiveWrites {
  constructor(private readonly db: ISqlDatabase, private readonly store: S3BackupBucketClient) {}

  async put(file: IS3SiteFile): Promise<string> {
    const { bucket, key, bytes } = file;
    const digest = sha256Hex(bytes);
    const existing = await this.store.getBytes(bucket, key);
    if (existing && sha256Hex(existing.bytes) !== digest) this.conflict();

    // Keep the reservation after an ambiguous reply. A retry can only write the same bytes.
    const claimed = await this.db.prepare(`INSERT INTO site_archive_object_digests(bucket,object_key,sha256) VALUES(?,?,?)
      ON CONFLICT(bucket,object_key) DO UPDATE SET sha256=excluded.sha256
      WHERE site_archive_object_digests.sha256=excluded.sha256 RETURNING sha256`)
      .bind(bucket, key, digest).first<{ sha256: string }>();
    if (!claimed) this.conflict();

    // The provider condition still protects an object created outside the import path on stores that enforce it.
    return existing ? existing.etag : this.store.putSiteFile(file);
  }

  private conflict(): never {
    throw new BackupConfigError('Site archive conflicts with an existing target object', { status: 409 });
  }
}
