import { Errors } from '@mosetta/core';
import { MAX_VIDEO_BYTES } from '@mosetta/content/media';
import type { IMediaStoredBytes, TMediaCheckpoint } from '@mosetta/media';
import type { IProjectMediaStorageBinding } from '@mosetta/tenancy';
import { S3MediaIntegrityError, S3MediaUpstreamError } from './errors';
import type { S3Client } from './s3Client';
import { S3MediaKeyCodec } from './s3MediaKeyCodec';
import { Sha256StreamHasher } from './streamingSha256';

export type TS3VerificationMode = 'source' | 'destination';
export type TS3CopyDestination = 'private' | 'public';

export interface IS3ExpectedObject {
  readonly sha256: string;
  readonly size: number;
  readonly type: string;
}

export interface IS3MediaUploadCoordinatorConfig {
  readonly client: S3Client;
  readonly binding: IProjectMediaStorageBinding;
}

export interface IS3InspectObjectRequest {
  readonly bucket: string;
  readonly physicalKey: string;
  readonly expected: IS3ExpectedObject;
  readonly mode: TS3VerificationMode;
  readonly checkpoint: TMediaCheckpoint;
}

export interface IS3CopyObjectRequest {
  readonly sourceLogicalKey: string;
  readonly source: IMediaStoredBytes;
  readonly destinationLogicalKey: string;
  readonly destination: TS3CopyDestination;
  readonly checkpoint: TMediaCheckpoint;
}

interface IVerifyingPipeState {
  readonly stream: TransformStream<Uint8Array, Uint8Array>;
  readonly isVerified: () => boolean;
  readonly bytes: () => number;
  readonly digestHex: () => string | null;
}

function throwForMode(
  mode: TS3VerificationMode,
  message: string,
  options?: { readonly upstreamStatus?: number; readonly parentError?: Error },
): never {
  switch (mode) {
    case 'source':
      if (options?.upstreamStatus !== undefined) {
        throw S3MediaUpstreamError.fromStatus('object read', options.upstreamStatus);
      }
      throw new S3MediaIntegrityError(message, {
        code: 'FORBIDDEN',
        parentError: options?.parentError,
      });
    case 'destination':
      throw new S3MediaIntegrityError(message, {
        code: 'IDENTITY_UNAVAILABLE',
        parentError: options?.parentError,
      });
    default:
      Errors.assertNever(mode, 'TS3VerificationMode');
  }
}

function createVerifyingPipe(expected: IS3ExpectedObject): IVerifyingPipeState {
  let verifiedBytes = 0;
  let streamVerified = false;
  let finalDigest: string | null = null;
  const hasher = Sha256StreamHasher.create();

  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      verifiedBytes += chunk.byteLength;
      if (verifiedBytes > expected.size) {
        controller.error(new S3MediaIntegrityError('Copied payload exceeded expected byte size', {
          code: 'FORBIDDEN',
          details: { expectedSize: expected.size, actualBytes: verifiedBytes },
        }));
        return;
      }
      hasher.update(chunk);
      controller.enqueue(chunk);
    },
    flush(controller) {
      const digest = hasher.digestHex();
      if (verifiedBytes !== expected.size || digest !== expected.sha256) {
        controller.error(new S3MediaIntegrityError('Copied payload failed streaming SHA-256 verification', {
          code: 'FORBIDDEN',
        }));
        return;
      }
      finalDigest = digest;
      streamVerified = true;
    },
  });

  return {
    stream,
    isVerified: () => streamVerified,
    bytes: () => verifiedBytes,
    digestHex: () => finalDigest,
  };
}

function resolveCopyTarget(
  binding: IProjectMediaStorageBinding,
  destinationLogicalKey: string,
  destination: TS3CopyDestination,
): { readonly bucket: string; readonly key: string; readonly cacheControl: string } {
  switch (destination) {
    case 'private':
      return {
        bucket: binding.privateBucket,
        key: S3MediaKeyCodec.privateKey(binding, destinationLogicalKey),
        cacheControl: 'private, no-store',
      };
    case 'public':
      return {
        bucket: binding.publicBucket,
        key: S3MediaKeyCodec.publicKey(binding, destinationLogicalKey),
        cacheControl: 'public, max-age=31536000, immutable',
      };
    default:
      Errors.assertNever(destination, 'TS3CopyDestination');
  }
}

function verifyLoadedSourceHeaders(res: Response, source: IMediaStoredBytes): boolean {
  const loadedVersion = S3MediaKeyCodec.parseVersion(res.headers.get('etag'));
  const loadedSize = S3MediaKeyCodec.parseContentLength(res.headers.get('content-length'));
  const loadedType = res.headers.get('content-type');
  const loadedChecksum = S3MediaKeyCodec.parseSha256Header(res.headers.get('x-amz-checksum-sha256'));
  return loadedVersion === source.version
    && loadedSize === source.size
    && loadedType === source.type
    && (loadedChecksum === null || loadedChecksum === source.sha256);
}

/**
 * Coordinates S3 object inspection, streaming SHA-256 verification, immutable copy
 * (`If-Match` / `If-None-Match: *`), and 412 idempotency verification.
 */
export class S3MediaUploadCoordinator {
  readonly #client: S3Client;

  readonly #binding: IProjectMediaStorageBinding;

  constructor(config: IS3MediaUploadCoordinatorConfig) {
    this.#client = config.client;
    this.#binding = config.binding;
  }

  async #hashFallback(request: IS3InspectObjectRequest, version: string): Promise<string> {
    await request.checkpoint();
    const loaded = await this.#client.get(request.bucket, request.physicalKey, {
      ifMatch: `"${version}"`,
    });
    if (!loaded.ok || !loaded.body) {
      await Sha256StreamHasher.cancelQuietly(loaded.body);
      throwForMode(request.mode, 'Conditional GET for checksum verification failed', {
        upstreamStatus: loaded.status,
      });
    }
    const loadedVersion = S3MediaKeyCodec.parseVersion(loaded.headers.get('etag'));
    const loadedSize = S3MediaKeyCodec.parseContentLength(loaded.headers.get('content-length'));
    const loadedType = loaded.headers.get('content-type');
    const headersMatch = loadedVersion === version
      && (loadedSize === null || loadedSize === request.expected.size)
      && (loadedType === null || loadedType === request.expected.type);
    if (!headersMatch) {
      await Sha256StreamHasher.cancelQuietly(loaded.body);
      throwForMode(request.mode, 'Conditional GET metadata drifted from HEAD snapshot');
    }
    try {
      const streamed = await Sha256StreamHasher.hashStream(loaded.body, request.expected.size);
      if (streamed.bytes !== request.expected.size) {
        throwForMode(request.mode, 'Streamed object byte count did not match expected size');
      }
      return streamed.sha256;
    } catch (caught) {
      if (request.mode === 'destination') {
        throw new S3MediaIntegrityError('Existing destination failed streaming SHA-256 verification', {
          code: 'IDENTITY_UNAVAILABLE',
          parentError: Errors.toError(caught),
        });
      }
      throw caught;
    }
  }

  async inspectObject(request: IS3InspectObjectRequest): Promise<IMediaStoredBytes> {
    await request.checkpoint();
    const head = await this.#client.head(request.bucket, request.physicalKey);
    await Sha256StreamHasher.cancelQuietly(head.body);
    if (!head.ok) {
      throwForMode(request.mode, 'HEAD object inspection failed', { upstreamStatus: head.status });
    }
    const size = S3MediaKeyCodec.parseContentLength(head.headers.get('content-length'));
    const contentType = head.headers.get('content-type');
    const exceedsCap = request.mode === 'source' && size !== null && size > MAX_VIDEO_BYTES;
    if (size === null || size !== request.expected.size || contentType !== request.expected.type || exceedsCap) {
      throwForMode(request.mode, 'Object HEAD metadata did not match expected size or content-type');
    }
    const version = S3MediaKeyCodec.parseVersion(head.headers.get('etag'));
    const headerSha256 = S3MediaKeyCodec.parseSha256Header(head.headers.get('x-amz-checksum-sha256'));
    const sha256 = headerSha256 ?? await this.#hashFallback(request, version);
    if (sha256 !== request.expected.sha256) {
      throwForMode(request.mode, 'Object SHA-256 digest did not match expected digest');
    }
    return { version, sha256, size, type: request.expected.type };
  }

  async copyObject(request: IS3CopyObjectRequest): Promise<IMediaStoredBytes> {
    const fromKey = S3MediaKeyCodec.privateKey(this.#binding, request.sourceLogicalKey);
    const target = resolveCopyTarget(this.#binding, request.destinationLogicalKey, request.destination);

    await request.checkpoint();
    const loaded = await this.#client.get(this.#binding.privateBucket, fromKey, {
      ifMatch: `"${request.source.version}"`,
    });
    if (!loaded.ok || !loaded.body) {
      await Sha256StreamHasher.cancelQuietly(loaded.body);
      throw S3MediaUpstreamError.fromStatus('GET copy source', loaded.status);
    }
    if (!verifyLoadedSourceHeaders(loaded, request.source)) {
      await Sha256StreamHasher.cancelQuietly(loaded.body);
      throw new S3MediaIntegrityError('Copy source metadata mismatched expected stored bytes', {
        code: 'FORBIDDEN',
      });
    }

    const pipe = createVerifyingPipe(request.source);
    let piped: ReadableStream<Uint8Array> | null = null;
    try {
      await request.checkpoint();
      piped = loaded.body.pipeThrough(pipe.stream);
      const putRes = await this.#client.putObject({
        bucket: target.bucket,
        key: target.key,
        body: piped,
        options: {
          contentType: request.source.type,
          contentLength: request.source.size,
          cacheControl: target.cacheControl,
          ifNoneMatch: '*',
          sha256: request.source.sha256,
        },
      });
      await Sha256StreamHasher.cancelQuietly(putRes.body);
      if (putRes.ok) {
        return this.#finalizeCopy(putRes, request.source, pipe);
      }
      if (putRes.status === 412) {
        await Sha256StreamHasher.cancelQuietly(piped ?? loaded.body);
        return await this.inspectObject({
          bucket: target.bucket,
          physicalKey: target.key,
          expected: request.source,
          mode: 'destination',
          checkpoint: request.checkpoint,
        });
      }
      throw new S3MediaUpstreamError(`S3 PUT copy destination failed with HTTP ${putRes.status}`, {
        code: 'IDENTITY_UNAVAILABLE',
        upstreamStatus: putRes.status,
        retryable: putRes.status >= 500,
      });
    } catch (caught) {
      await Sha256StreamHasher.cancelQuietly(piped);
      await Sha256StreamHasher.cancelQuietly(loaded.body);
      throw caught;
    }
  }

  #finalizeCopy(
    putRes: Response,
    source: IMediaStoredBytes,
    pipe: IVerifyingPipeState,
  ): IMediaStoredBytes {
    if (!pipe.isVerified() || pipe.bytes() !== source.size || pipe.digestHex() !== source.sha256) {
      throw new S3MediaIntegrityError('S3 PUT completed without full streaming SHA-256 verification', {
        code: 'IDENTITY_UNAVAILABLE',
      });
    }
    const putChecksum = S3MediaKeyCodec.parseSha256Header(putRes.headers.get('x-amz-checksum-sha256'));
    if (putChecksum !== null && putChecksum !== source.sha256) {
      throw new S3MediaIntegrityError('S3 PUT returned a mismatched x-amz-checksum-sha256 header', {
        code: 'IDENTITY_UNAVAILABLE',
      });
    }
    return { ...source, version: S3MediaKeyCodec.parseVersion(putRes.headers.get('etag')) };
  }
}
