import { Errors } from '@mosetta/core';
import { EMPTY_SHA256_HEX, S3Client, S3SigV4Signer } from '@mosetta/s3-media/http';
import { parseListing } from '@mosetta/stores';
import type { IListedObject, IListingPage, IS3Credentials } from '@mosetta/stores';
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

export interface ISnapshotObject {
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  readonly etag: string;
}

export interface IS3SiteFile {
  readonly bucket: string;
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  readonly cacheControl?: string;
}

export function normalizeEtag(etag: string): string {
  return etag.trim().replace(/^W\//, '').replace(/^"+|"+$/g, '').toLowerCase();
}

export async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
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

  /** Lists all objects under a prefix across ListObjectsV2 pages. */
  async listAll(bucket: string, prefix = '', required = false): Promise<IListedObject[]> {
    const all: IListedObject[] = [];
    for await (const page of this.pages(bucket, prefix, { required })) all.push(...page.contents);
    return all;
  }

  async listPrefixes(bucket: string, prefix: string): Promise<string[]> {
    const children: string[] = [];
    for await (const page of this.pages(bucket, prefix, { delimiter: '/' })) children.push(...(page.prefixes ?? []));
    return children;
  }

  private async *pages(bucket: string, prefix: string, options: { required?: boolean; delimiter?: string }): AsyncGenerator<IListingPage> {
    let continuationToken: string | null = null;
    for (;;) {
      const url = new URL(`${this.endpoint}${encodeURIComponent(bucket)}`);
      url.searchParams.set('list-type', '2');
      if (prefix) url.searchParams.set('prefix', prefix);
      if (options.delimiter) url.searchParams.set('delimiter', options.delimiter);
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
      if (res.status === 404 && !options.required) return;
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 200);
        throw new BackupTransportError(`S3 ListObjectsV2 "${bucket}" returned HTTP ${res.status}: ${detail}`, {
          status: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      const page = parseListing(await res.text());
      yield page;
      if (!page.next) return;
      continuationToken = page.next;
    }
  }

  async getBytes(bucket: string, key: string, ifMatch?: string): Promise<ISnapshotObject | null> {
    const res = await this.readObject(bucket, key, ifMatch ? `"${normalizeEtag(ifMatch)}"` : undefined);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new BackupTransportError(`S3 GET ${bucket}/${key} failed with HTTP ${res.status}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, contentType: res.headers.get('content-type') ?? undefined, etag: normalizeEtag(res.headers.get('etag') ?? '') };
  }

  protected readObject(bucket: string, key: string, ifMatch?: string): Promise<Response> {
    return this.client.get(bucket, key, ifMatch ? { ifMatch } : undefined);
  }

  /** A server-side copy keeps a snapshot independently restorable after its predecessor is pruned. */
  async copyBytes(bucket: string, sourceKey: string, destinationKey: string): Promise<boolean> {
    const headers = { 'x-amz-copy-source': `/${[bucket, ...sourceKey.split('/')].map(encodeURIComponent).join('/')}` };
    const url = await S3SigV4Signer.presignUrl({
      method: 'PUT', url: this.client.objectUrl(bucket, destinationKey), credentials: this.credentials,
      region: this.region, headers, expiresSeconds: 300, now: new Date(this.now()),
    });
    const response = await this.fetchImpl(url, { method: 'PUT', headers });
    if (response.status === 404) return false;
    const body = await response.text();
    if (!response.ok || !/<CopyObjectResult[\s>]/.test(body) || /<Error[\s>]/.test(body)) {
      throw new BackupTransportError(`Backup S3 CopyObject failed (HTTP ${response.status})`);
    }
    return true;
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

  protected createSiteFile(file: IS3SiteFile): Promise<Response> {
    const { bucket, key, bytes, contentType, cacheControl } = file;
    return this.client.put(bucket, key, bytes, { contentType, cacheControl, ifNoneMatch: '*' });
  }

  /** Immutable site import: retries may reuse an identical object, concurrent writes may never be overwritten. */
  async putSiteFile(file: IS3SiteFile): Promise<string> {
    const { bucket, key, bytes } = file;
    const res = await this.createSiteFile(file);
    await res.body?.cancel();
    if (res.ok) return normalizeEtag(res.headers.get('etag') ?? '');
    if (res.status !== 412) throw new BackupTransportError(`Site archive object write returned HTTP ${res.status}`, { status: res.status });
    const prior = await this.getBytes(bucket, key);
    if (!prior || prior.bytes.length !== bytes.length || !bytes.every((v, i) => v === prior.bytes[i])) {
      throw new BackupConfigError('Site archive conflicts with an existing target object');
    }
    return prior.etag;
  }

  async replaceSiteFile(file: IS3SiteFile, expectedEtag: string): Promise<string> {
    const response = await this.updateSiteFile(file, expectedEtag);
    await response.body?.cancel();
    if (!response.ok) throw new BackupConfigError('The target manifest changed during import', { status: 409 });
    return normalizeEtag(response.headers.get('etag') ?? '');
  }

  protected updateSiteFile(file: IS3SiteFile, expectedEtag: string): Promise<Response> {
    const { bucket, key, bytes, contentType, cacheControl } = file;
    return this.client.put(bucket, key, bytes, { contentType, cacheControl, ifMatch: `"${normalizeEtag(expectedEtag)}"` });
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
