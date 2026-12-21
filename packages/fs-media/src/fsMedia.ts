import { Errors } from '@mosetta/core';
import { S3Client, S3SigV4Signer } from '@mosetta/s3-media/http';
import type { IS3ClientConfig, IS3PutOptions } from '@mosetta/s3-media/http';
import { encodeKey, presignUrl } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import { importTag, importTime, retainedMetadata } from './objectMetadata';
import { ObjectGateway } from './objectGateway';
import { FsMediaError, readStream, StagedFile, target, validateBucket } from './objectFiles';
import type { ITarget, TObjectBody } from './objectFiles';
import { ObjectIndex } from './objectIndex';
import type { IMetadata } from './objectIndex';
import { listing, objectResponse, readCondition } from './objectResponse';
import type { IFsReadOptions } from './objectResponse';

export { FsMediaError } from './objectFiles';
export type { IFsReadOptions } from './objectResponse';

export interface IFsMediaConfig {
  readonly root: string;
  /** A dedicated local root with hashed file names, full object metadata and exclusive writer ownership. */
  readonly layout?: 'path' | 'digest';
  /** Local credentials, separate from the optional upstream S3 account. */
  readonly credentials: IS3Credentials;
  readonly readOnly?: { readonly credentials: IS3Credentials; readonly buckets: readonly string[] };
  readonly s3?: IS3ClientConfig;
  readonly cacheMaxMb?: number;
  readonly now?: () => number;
}

export interface IFsWriteOptions extends IS3PutOptions {
  readonly signal?: AbortSignal;
  readonly checksum?: string;
  readonly contentMd5?: string;
  /** Only accepted on a digest root. Imports are trusted local operations, never HTTP overrides. */
  readonly importETag?: string;
  readonly importLastModified?: Date | string | number;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface IFsPresignOptions extends ITarget {
  readonly endpoint: string;
  readonly method: 'PUT' | 'GET';
  readonly expiresSeconds: number;
  readonly headers?: Readonly<Record<string, string>>;
}

interface IUpload extends ITarget {
  readonly options: IFsWriteOptions;
  readonly body: TObjectBody;
}

function cacheLimit(config: IFsMediaConfig): number | null {
  if (!config.s3) return null;
  const bytes = Math.floor((config.cacheMaxMb ?? 512) * 1024 * 1024);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new FsMediaError('Invalid cache limit');
  return bytes;
}

function validUpload(file: StagedFile, options: IFsWriteOptions): boolean {
  if (options.contentLength !== undefined && file.size !== options.contentLength) return false;
  if (options.contentMd5 !== undefined && file.md5 !== options.contentMd5) return false;
  if (options.sha256 !== undefined && file.sha256 !== options.sha256) return false;
  return options.checksum === undefined || options.checksum === Buffer.from(file.sha256, 'hex').toString('base64');
}

function conditionFailed(current: IMetadata | undefined, options: IFsWriteOptions): boolean {
  if (options.ifNoneMatch && current) return true;
  if (!options.ifMatch) return false;
  return !current || (options.ifMatch !== '*' && options.ifMatch !== current.etag);
}

/** Path-style storage for trusted callers, with a separate presigned browser entry point. */
export class FsMediaStore {
  private readonly index: ObjectIndex;

  private readonly remote?: S3Client;

  private readonly gateway: ObjectGateway;

  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly config: IFsMediaConfig) {
    if (!config.credentials.accessKeyId || !config.credentials.secretAccessKey) throw new FsMediaError('Missing local credentials');
    const reader = config.readOnly?.credentials;
    if (reader && (!reader.secretAccessKey || !reader.accessKeyId || reader.accessKeyId === config.credentials.accessKeyId)) {
      throw new FsMediaError('Use distinct credentials for the read-only identity');
    }
    this.remote = config.s3 && new S3Client(config.s3);
    if (config.layout === 'digest' && this.remote) throw new FsMediaError('Digest roots only support local storage');
    this.index = new ObjectIndex(config.root, cacheLimit(config), {
      origin: this.remote?.internalEndpoint ?? 'local', digest: config.layout === 'digest',
    });
    this.gateway = new ObjectGateway(this, config);
  }

  handle(request: Request): Promise<Response> {
    return this.gateway.handle(request, false);
  }

  handlePresigned(request: Request): Promise<Response> {
    return this.gateway.handle(request, true);
  }

  presign(options: IFsPresignOptions): Promise<string> {
    const { bucket, key } = target(options.bucket, options.key);
    const endpoint = S3SigV4Signer.normalizeEndpointUrl(options.endpoint, true);
    return presignUrl({
      method: options.method, url: `${endpoint}${bucket}/${encodeKey(key)}`,
      headers: options.headers, expiresSeconds: options.expiresSeconds,
      credentials: this.config.credentials, now: new Date(this.config.now?.() ?? Date.now()),
    });
  }

  // Serialise same-key requests only. No slow S3 operation can publish a stale fill after a PUT.
  private async run(object: ITarget, operation: () => Promise<Response>): Promise<Response> {
    const id = `${object.bucket}/${object.key}`;
    const previous = this.pending.get(id);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.pending.set(id, promise);
    try {
      await previous;
      return await operation();
    } catch (caught) {
      throw new FsMediaError('Object storage operation failed', Errors.toError(caught));
    } finally {
      resolve();
      if (this.pending.get(id) === promise) this.pending.delete(id);
    }
  }

  get(bucket: string, key: string, options: IFsReadOptions = {}): Promise<Response> {
    const object = target(bucket, key);
    return this.run(object, () => this.read(object, options));
  }

  head(bucket: string, key: string, options: IFsReadOptions = {}): Promise<Response> {
    return this.get(bucket, key, { ...options, head: true });
  }

  private async read(object: ITarget, options: IFsReadOptions): Promise<Response> {
    const row = this.index.find(object);
    if (!this.remote) return row ? objectResponse(this.index, row, options) : new Response(null, { status: 404 });
    if (row && /\bimmutable\b/i.test(row.cacheControl)) return objectResponse(this.index, row, options);
    const { bucket, key } = object;
    // Mutable entries must be revalidated against S3, including writes from other nodes.
    if (row || options.head) {
      const head = await this.remote.head(bucket, key);
      if (!head.ok) {
        if (head.status === 404) this.index.remove(object);
        return head;
      }
      const etag = head.headers.get('etag') ?? '';
      if (options.head) return readCondition(etag, options) ?? head;
      const current = this.index.find(object);
      if (current?.etag === etag) return objectResponse(this.index, current, options);
      this.index.remove(object);
    }
    const response = await this.remote.get(bucket, key, options);
    return this.fill(response, object, options);
  }

  private async fill(response: Response, object: ITarget, options: IFsReadOptions): Promise<Response> {
    if (!response.ok) return response;
    const etag = response.headers.get('etag');
    const conditional = etag && readCondition(etag, options);
    if (conditional) {
      await response.body?.cancel();
      return conditional;
    }
    const size = Number(response.headers.get('content-length') ?? -1);
    if (!etag || !response.body || response.status !== 200 || !this.cacheable(size)) return response;
    const metadata = {
      ...object, size, etag,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      cacheControl: response.headers.get('cache-control') ?? '',
    };
    const file = new StagedFile(this.index.root);
    try {
      await file.write(response.body, size);
      if (file.size !== size) throw new FsMediaError('Truncated S3 object');
      this.index.save(metadata, file);
      return objectResponse(this.index, metadata, options);
    } finally {
      file.discard();
    }
  }

  private cacheable(size: number): boolean {
    const limit = this.index.maxBytes;
    return limit === null || (limit > 0 && size >= 0 && size <= limit);
  }

  put(...args: [bucket: string, key: string, body: TObjectBody, options?: IFsWriteOptions]): Promise<Response> {
    const [bucket, key, body, options = {}] = args;
    const object = target(bucket, key);
    return this.run(object, () => this.write({ ...object, options, body }));
  }

  private writer(signal?: AbortSignal): S3Client | undefined {
    const s3 = this.config.s3;
    if (!signal || !s3) return this.remote;
    const send = s3.fetch ?? fetch;
    return new S3Client({ ...s3, fetch: (url, init) => send(url, { ...init, signal }) });
  }

  private validateImport(options: IFsWriteOptions): void {
    const importing = options.importETag !== undefined || options.importLastModified !== undefined || options.metadata !== undefined;
    if (importing && this.config.layout !== 'digest') throw new FsMediaError('Object imports require a digest root');
  }

  private async write(upload: IUpload): Promise<Response> {
    const { bucket, key, body, options } = upload;
    if (!this.remote && conditionFailed(this.index.find(upload), options)) return new Response(null, { status: 412 });
    this.validateImport(options);
    const file = new StagedFile(this.index.root, options.contentMd5 !== undefined);
    try {
      await file.write(body, options.contentLength, options.signal);
      options.signal?.throwIfAborted();
      if (!validUpload(file, options)) return new Response(null, { status: 400 });
      if (options.importLastModified !== undefined) file.setModified(importTime(options.importLastModified));
      const remote = this.writer(options.signal);
      const response = remote
        ? await remote.put(bucket, key, readStream(file.path), { ...options, sha256: file.sha256, contentLength: file.size })
        : new Response(null, { headers: { etag: importTag(options.importETag ?? file.sha256) } });
      if (!response.ok) return response;
      const etag = response.headers.get('etag');
      if (etag && this.cacheable(file.size)) {
        this.index.save({
          bucket, key, size: file.size, etag, contentType: options.contentType ?? 'application/octet-stream',
          cacheControl: options.cacheControl ?? '',
          metadata: options.metadata && JSON.stringify(retainedMetadata(new Headers(options.metadata))),
        }, file);
      } else {
        this.index.remove(upload);
      }
      return response;
    } finally {
      file.discard();
    }
  }

  delete(bucket: string, key: string, signal?: AbortSignal): Promise<Response> {
    const object = target(bucket, key);
    return this.run(object, async () => {
      signal?.throwIfAborted();
      const response = await this.writer(signal)?.delete(bucket, key) ?? new Response(null, { status: 204 });
      if (response.ok || response.status === 404) this.index.remove(object);
      return response;
    });
  }

  async list(bucket: string, query = new URLSearchParams()): Promise<Response> {
    validateBucket(bucket);
    if (!this.remote || !this.config.s3) return listing(this.index, bucket, query);
    const url = new URL(`${this.remote.internalEndpoint}${bucket}/`);
    url.search = query.toString();
    url.searchParams.set('list-type', '2');
    const headers = await S3SigV4Signer.signRequest({
      url: url.href, method: 'GET', credentials: this.config.s3.credentials, region: this.remote.region,
    });
    return (this.config.s3.fetch ?? fetch)(url.href, { headers: { ...headers } });
  }

  cacheBytes(): Promise<number> {
    return Promise.resolve(this.remote ? this.index.bytes : 0);
  }

  close(): void {
    this.index.close();
  }
}
