import { Errors } from '@mosetta/core';
import { metaPath } from '@mosetta/content/paths';
import { previewDocPath } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import type { IResourceOwnership } from '@mosetta/tenancy';
import { S3MediaIntegrityError, S3MediaUpstreamError } from './errors';
import type { S3Client } from './s3Client';
import { S3MediaKeyCodec } from './s3MediaKeyCodec';
import { Sha256StreamHasher } from './streamingSha256';

const PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export interface IS3MediaPreviewReaderConfig {
  readonly client: S3Client;
  readonly bucket: string;
  readonly privatePrefix: string;
}

/**
 * Reads primary-owned preview documents from a private S3 bucket with bounded JSON parsing
 * and ownership (`scopeId` + `accessVersion`) verification.
 */
export class S3MediaPreviewReader {
  readonly #client: S3Client;

  readonly #bucket: string;

  readonly #privatePrefix: string;

  constructor(config: IS3MediaPreviewReaderConfig) {
    this.#client = config.client;
    this.#bucket = config.bucket;
    this.#privatePrefix = config.privatePrefix;
  }

  static async readBoundedJson(
    body: ReadableStream<Uint8Array>,
    maxBytes: number = PREVIEW_MAX_BYTES,
  ): Promise<unknown> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) {
          throw new S3MediaIntegrityError('Preview JSON document exceeded maximum allowed size', {
            code: 'FORBIDDEN',
            details: { maxBytes, size },
          });
        }
        chunks.push(next.value);
      }
    } finally {
      await Sha256StreamHasher.cancelQuietly(reader);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch (caught) {
      throw new S3MediaUpstreamError('Preview document is not valid JSON', {
        code: 'IDENTITY_UNAVAILABLE',
        retryable: false,
        parentError: Errors.toError(caught),
      });
    }
  }

  async #readDocument(key: string): Promise<Record<string, unknown>> {
    const physical = this.#privatePrefix + key;
    const head = await this.#client.head(this.#bucket, physical);
    await Sha256StreamHasher.cancelQuietly(head.body);
    if (!head.ok) {
      throw new S3MediaIntegrityError('Preview document is not accessible', { code: 'FORBIDDEN' });
    }
    const size = S3MediaKeyCodec.parseContentLength(head.headers.get('content-length'));
    if (size === null || size > PREVIEW_MAX_BYTES) {
      throw new S3MediaIntegrityError('Preview document size is missing or exceeds limit', { code: 'FORBIDDEN' });
    }
    const etag = S3MediaKeyCodec.parseVersion(head.headers.get('etag'));
    const res = await this.#client.get(this.#bucket, physical, { ifMatch: `"${etag}"` });
    if (!res.ok || !res.body) {
      await Sha256StreamHasher.cancelQuietly(res.body);
      throw new S3MediaIntegrityError('Preview document GET failed', { code: 'FORBIDDEN' });
    }
    if (S3MediaKeyCodec.parseVersion(res.headers.get('etag')) !== etag) {
      await Sha256StreamHasher.cancelQuietly(res.body);
      throw new S3MediaIntegrityError('Preview document ETag drifted between HEAD and GET', { code: 'FORBIDDEN' });
    }
    const document = await S3MediaPreviewReader.readBoundedJson(res.body);
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new S3MediaIntegrityError('Preview document must be a JSON object', { code: 'FORBIDDEN' });
    }
    return document as Record<string, unknown>;
  }

  async read(target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown> {
    const meta = await this.#readDocument(metaPath(target.kind, target.page));
    if (meta.scopeId !== ownership.scopeId || meta.accessVersion !== ownership.accessVersion) {
      throw new S3MediaIntegrityError('Preview document ownership metadata mismatch', { code: 'FORBIDDEN' });
    }
    return this.#readDocument(previewDocPath(target));
  }
}

/** @deprecated Use `new S3MediaPreviewReader({ client, bucket, privatePrefix })` instead. */
export function s3MediaPreviewReader(
  client: S3Client,
  bucket: string,
  privatePrefix: string,
): (target: IPreviewTarget, ownership: IResourceOwnership) => Promise<unknown> {
  const reader = new S3MediaPreviewReader({ client, bucket, privatePrefix });
  return (target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown> => reader.read(target, ownership);
}
