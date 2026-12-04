import type { IMediaUploadTicket } from '@mosetta/content/media';
import { expiredUploadKeys } from '@mosetta/media';
import type { TExpiredMediaUpload } from '@mosetta/media';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import type {
  IMediaPublishCopy,
  IMediaSaveCopy,
  IMediaStorageBinding,
  IMediaStoredBytes,
  TMediaCheckpoint,
} from '@mosetta/media';
import type {
  IMediaSavedRecord,
  IMediaTicketRecord,
  IProjectMediaStorageBinding,
} from '@mosetta/tenancy';
import {
  S3MediaIntegrityError,
  S3MediaTicketError,
  S3MediaUpstreamError,
} from './errors';
import type { S3Client } from './s3Client';
import { S3MediaKeyCodec } from './s3MediaKeyCodec';
import type { IMediaByteRange } from './s3MediaKeyCodec';
import { S3MediaUploadCoordinator } from './s3MediaUploadCoordinator';
import { Sha256StreamHasher } from './streamingSha256';

export interface IS3MediaStorageConfig {
  readonly projectId: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly binding: IProjectMediaStorageBinding;
  readonly client: S3Client;
  readonly now?: () => number;
}

export interface IS3MediaReadOptions {
  readonly range?: string;
  readonly head?: boolean;
}

interface IReadVerificationContext {
  readonly asset: IMediaSavedRecord;
  readonly range: IMediaByteRange | null;
  readonly isHead: boolean;
}

function isMatchingReadResponse(res: Response, ctx: IReadVerificationContext): boolean {
  const { asset, range, isHead } = ctx;
  const version = S3MediaKeyCodec.parseVersion(res.headers.get('etag'));
  const contentType = res.headers.get('content-type');
  const contentLength = S3MediaKeyCodec.parseContentLength(res.headers.get('content-length'));
  const checksum = S3MediaKeyCodec.parseSha256Header(res.headers.get('x-amz-checksum-sha256'));

  if (
    version !== asset.savedVersion
    || contentType !== asset.type
    || (checksum !== null && checksum !== asset.sha256)
  ) {
    return false;
  }
  if (isHead) {
    return res.status === 200 && contentLength === asset.size;
  }
  const expectedStatus = range ? 206 : 200;
  const expectedLength = range ? range.length : asset.size;
  const expectedContentRange = range
    ? `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.size}`
    : null;
  return res.status === expectedStatus
    && Boolean(res.body)
    && contentLength === expectedLength
    && (expectedContentRange === null || res.headers.get('content-range') === expectedContentRange);
}

function buildReadResponseHeaders(asset: IMediaSavedRecord, range: IMediaByteRange | null): Headers {
  const headers = new Headers({
    'content-type': asset.type,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    etag: `"${asset.savedVersion}"`,
    'content-length': String(range?.length ?? asset.size),
  });
  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.size}`);
  }
  return headers;
}

/**
 * Portable S3-compatible media storage binding implementing the full media security contract
 * (private/public bucket isolation, fingerprint verification, streaming SHA-256, conditional writes,
 * 412 idempotency verification, and leased range reads).
 */
export class S3MediaStorage implements IMediaStorageBinding {
  readonly projectId: string;

  readonly bindingId: string;

  readonly physicalFingerprint: string;

  readonly sourceKey: string;

  readonly sourceGeneration: number;

  readonly #binding: IProjectMediaStorageBinding;

  readonly #client: S3Client;

  readonly #coordinator: S3MediaUploadCoordinator;

  readonly #now: () => number;

  constructor(config: IS3MediaStorageConfig) {
    S3MediaKeyCodec.validateBinding(config.projectId, config.binding);
    this.projectId = config.projectId;
    this.bindingId = config.binding.bindingId;
    this.physicalFingerprint = config.binding.physicalFingerprint;
    this.sourceKey = config.sourceKey;
    this.sourceGeneration = config.sourceGeneration;
    this.#binding = config.binding;
    this.#client = config.client;
    this.#coordinator = new S3MediaUploadCoordinator({
      client: config.client,
      binding: config.binding,
    });
    this.#now = config.now ?? Date.now;
  }

  async issue(ticket: IMediaTicketRecord, checkpoint: () => void): Promise<IMediaUploadTicket['upload']> {
    const at = this.#now();
    if (ticket.expiresAtMs - at < 1000) {
      throw new S3MediaTicketError('Upload ticket has less than 1 second remaining');
    }
    const headers = {
      'content-type': ticket.type,
      'if-none-match': '*',
      'cache-control': 'private, no-store',
      // Some S3 implementations ignore conditional PUTs. Sign an enforced body checksum as well.
      'x-amz-checksum-sha256': S3MediaKeyCodec.formatSha256Header(ticket.sha256),
    };
    const key = S3MediaKeyCodec.privateKey(this.#binding, ticket.stagingKey);
    checkpoint();
    const signed = await this.#client.presignPut(this.#binding.privateBucket, key, {
      headers: { ...headers, 'content-length': String(ticket.size) },
      expiresSeconds: Math.max(1, Math.floor((ticket.expiresAtMs - at) / 1000)),
      now: new Date(at),
    });
    checkpoint();
    if (ticket.expiresAtMs <= this.#now()) {
      throw new S3MediaTicketError('Upload ticket expired during presigned URL issuance');
    }
    return { method: 'PUT', url: signed, headers };
  }

  inspectStage(ticket: IMediaTicketRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#coordinator.inspectObject({
      bucket: this.#binding.privateBucket,
      physicalKey: S3MediaKeyCodec.privateKey(this.#binding, ticket.stagingKey),
      expected: ticket,
      mode: 'source',
      checkpoint,
    });
  }

  async discardExpired(ticket: TExpiredMediaUpload, unclaimed: boolean): Promise<void> {
    for (const key of expiredUploadKeys(this.projectId, ticket, unclaimed)) {
      const res = await this.#client.delete(this.#binding.privateBucket, S3MediaKeyCodec.privateKey(this.#binding, key));
      await res.body?.cancel();
      if (!res.ok && res.status !== 404) throw S3MediaUpstreamError.fromStatus('delete expired upload', res.status);
    }
  }

  inspectSaved(asset: IMediaSavedRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#coordinator.inspectObject({
      bucket: this.#binding.privateBucket,
      physicalKey: S3MediaKeyCodec.privateKey(this.#binding, asset.savedKey),
      expected: asset,
      mode: 'source',
      checkpoint,
    });
  }

  save(plan: IMediaSaveCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#coordinator.copyObject({
      sourceLogicalKey: plan.ticket.stagingKey,
      source: plan.source,
      destinationLogicalKey: plan.savedKey,
      destination: 'private',
      checkpoint,
    });
  }

  publish(plan: IMediaPublishCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#coordinator.copyObject({
      sourceLogicalKey: plan.asset.savedKey,
      source: plan.source,
      destinationLogicalKey: plan.asset.finalKey,
      destination: 'public',
      beforePublicWrite: plan.beforePublicWrite,
      checkpoint,
    });
  }

  async read(
    asset: IMediaSavedRecord,
    options: IS3MediaReadOptions,
    lease: IResourceReadLease,
  ): Promise<Response> {
    const range = S3MediaKeyCodec.parseRange(options.range, asset.size);
    await lease.confirm();
    lease.checkpoint();

    const physical = S3MediaKeyCodec.privateKey(this.#binding, asset.savedKey);
    const isHead = options.head === true;
    const res = isHead
      ? await this.#client.head(this.#binding.privateBucket, physical)
      : await this.#client.get(this.#binding.privateBucket, physical, {
        ifMatch: `"${asset.savedVersion}"`,
        ...(range ? { range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}),
      });

    if (!res.ok) {
      await Sha256StreamHasher.cancelQuietly(res.body);
      throw S3MediaUpstreamError.fromStatus(isHead ? 'HEAD asset' : 'GET asset', res.status);
    }
    if (isHead) {
      await Sha256StreamHasher.cancelQuietly(res.body);
    }
    if (!isMatchingReadResponse(res, { asset, range, isHead })) {
      await Sha256StreamHasher.cancelQuietly(res.body);
      throw new S3MediaIntegrityError('Asset read response metadata did not match leased snapshot', {
        code: 'FORBIDDEN',
      });
    }

    return new Response(isHead ? null : res.body, {
      status: range ? 206 : 200,
      headers: buildReadResponseHeaders(asset, range),
    });
  }

  publicUrl(finalKey: string): string {
    return S3MediaKeyCodec.publicUrl(this.#binding, finalKey);
  }
}
