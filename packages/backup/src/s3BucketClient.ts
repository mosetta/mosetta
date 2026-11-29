import { Errors } from '@mosetta/core';
import { EMPTY_SHA256_HEX, S3Client, S3SigV4Signer } from '@mosetta/s3-media/http';
import { parseListing } from '@mosetta/stores';
import type { IListedObject, IS3Credentials } from '@mosetta/stores';
import { BackupConfigError, BackupTransportError } from './errors';

export interface IS3BackupEndpointConfig {
  readonly endpoint: string;
  readonly credentials: IS3Credentials;
  readonly region?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export interface IS3IncrementalSyncStats {
  readonly listed: number;
  readonly uploaded: number;
  readonly skipped: number;
  readonly bytesUploaded: number;
}

function normalizeEtag(etag: string): string {
  return etag.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '').toLowerCase();
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  const lanes = Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(lanes);
}

/**
 * Path-style S3 client tailored for backup, restore, and incremental bucket sync
 * using `@mosetta/s3-media` SigV4 signing and `@mosetta/stores` ListObjectsV2 pagination.
 */
export class S3BackupBucketClient {
  readonly endpoint: string;

  readonly region: string;

  private readonly client: S3Client;

  private readonly credentials: IS3Credentials;

  private readonly fetchImpl: typeof fetch;

  private readonly now: () => number;

  constructor(config: IS3BackupEndpointConfig) {
    if (!config.endpoint?.trim()) {
      throw new BackupConfigError('S3 backup endpoint must be non-empty');
    }
    this.client = new S3Client({
      internalEndpoint: config.endpoint,
      credentials: config.credentials,
      region: config.region,
      fetch: config.fetch,
      now: config.now,
    });
    this.endpoint = this.client.internalEndpoint;
    this.region = this.client.region;
    this.credentials = config.credentials;
    this.fetchImpl = (config.fetch ?? fetch).bind(globalThis);
    this.now = config.now ?? Date.now;
  }

  /** Lists all objects in `bucket` under optional `prefix` across all ListObjectsV2 pages. */
  async listAll(bucket: string, prefix = ''): Promise<IListedObject[]> {
    const all: IListedObject[] = [];
    let continuationToken: string | null = null;
    for (;;) {
      const url = new URL(`${this.endpoint}${encodeURIComponent(bucket)}`);
      url.searchParams.set('list-type', '2');
      if (prefix) url.searchParams.set('prefix', prefix);
      if (continuationToken) url.searchParams.set('continuation-token', continuationToken);

      const signed = await S3SigV4Signer.signRequest({
        method: 'GET',
        url: url.toString(),
        credentials: this.credentials,
        region: this.region,
        payloadHash: EMPTY_SHA256_HEX,
        now: new Date(this.now()),
      });

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), { method: 'GET', headers: { ...signed } });
      } catch (caught) {
        throw new BackupTransportError(`S3 ListObjectsV2 failed for bucket "${bucket}": ${Errors.toError(caught).message}`, {
          parentError: Errors.toError(caught),
        });
      }
      if (res.status === 404) return [];
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 200);
        throw new BackupTransportError(`S3 ListObjectsV2 "${bucket}" returned HTTP ${res.status}: ${detail}`, {
          status: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      const page = parseListing(await res.text());
      all.push(...page.contents);
      if (!page.next) break;
      continuationToken = page.next;
    }
    return all;
  }

  async getBytes(bucket: string, key: string): Promise<{ readonly bytes: Uint8Array; readonly contentType?: string } | null> {
    const res = await this.client.get(bucket, key);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new BackupTransportError(`S3 GET ${bucket}/${key} failed with HTTP ${res.status}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, contentType: res.headers.get('content-type') ?? undefined };
  }

  async putBytes(options: {
    readonly bucket: string;
    readonly key: string;
    readonly bytes: Uint8Array;
    readonly contentType?: string;
  }): Promise<void> {
    const res = await this.client.put(options.bucket, options.key, options.bytes, {
      contentType: options.contentType,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      throw new BackupTransportError(`S3 PUT ${options.bucket}/${options.key} failed with HTTP ${res.status}: ${detail}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
  }

  async deleteKey(bucket: string, key: string): Promise<void> {
    const res = await this.client.delete(bucket, key);
    if (res.status === 404 || res.ok) return;
    throw new BackupTransportError(`S3 DELETE ${bucket}/${key} failed with HTTP ${res.status}`, {
      status: res.status,
      retryable: res.status >= 500 || res.status === 429,
    });
  }

  /**
   * Copies objects listed in `sourceObjects` from `source` bucket into `this` destination bucket
   * under `destPrefix`, skipping objects that already match both `size` and normalized `etag`.
   */
  async syncFrom(options: {
    readonly source: S3BackupBucketClient;
    readonly sourceBucket: string;
    readonly sourceObjects: readonly IListedObject[];
    readonly destBucket: string;
    readonly destPrefix: string;
    readonly concurrency?: number;
  }): Promise<IS3IncrementalSyncStats> {
    const existing = await this.listAll(options.destBucket, options.destPrefix);
    const existingByKey = new Map<string, IListedObject>();
    for (const obj of existing) existingByKey.set(obj.key, obj);

    let uploaded = 0;
    let skipped = 0;
    let bytesUploaded = 0;

    await runPool(options.sourceObjects, options.concurrency ?? 6, async (srcObj) => {
      const destKey = `${options.destPrefix}${srcObj.key}`;
      const match = existingByKey.get(destKey);
      if (
        match
        && match.size === srcObj.size
        && srcObj.etag
        && normalizeEtag(match.etag) === normalizeEtag(srcObj.etag)
      ) {
        skipped += 1;
        return;
      }
      const downloaded = await options.source.getBytes(options.sourceBucket, srcObj.key);
      if (!downloaded) return;
      await this.putBytes({
        bucket: options.destBucket,
        key: destKey,
        bytes: downloaded.bytes,
        contentType: downloaded.contentType,
      });
      uploaded += 1;
      bytesUploaded += downloaded.bytes.byteLength;
    });

    return {
      listed: options.sourceObjects.length,
      uploaded,
      skipped,
      bytesUploaded,
    };
  }
}
