import { IdentityError } from '@mosetta/identity';
import { MAX_VIDEO_BYTES, PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import { metaPath } from '@mosetta/content/paths';
import type { IMediaUploadTicket } from '@mosetta/content/media';
import { previewDocPath } from '@mosetta/server/previewToken';
import type { IPreviewTarget } from '@mosetta/server/previewToken';
import { safeStoreKey } from '@mosetta/stores';
import type { IS3Connector, IS3Credentials, IStoreConnector } from '@mosetta/stores';
import { mediaStorageFingerprint } from '@mosetta/tenancy';
import type {
  IManagedMediaProfile,
  IMediaSavedRecord,
  IMediaTicketRecord,
  IProjectMediaStorageBinding,
  IResourceCatalogueSource,
  IResourceOwnership,
} from '@mosetta/tenancy';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import type {
  IMediaBackendOpen,
  IMediaPublishCopy,
  IMediaSaveCopy,
  IMediaStorageBackend,
  IMediaStorageBinding,
  IMediaStoredBytes,
  TMediaCheckpoint,
} from '@mosetta/media';
import { normalizeEndpointUrl, S3Client } from './s3Client';
import { bytesToHex, createIncrementalSha256, sha256Hex, streamedSha256 } from './streamingSha256';

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PROFILE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export interface IMediaByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface IS3MediaStorageConfig {
  readonly projectId: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  readonly binding: IProjectMediaStorageBinding;
  readonly client: S3Client;
  readonly now?: () => number;
}

export interface IS3MediaBackendConfig {
  readonly profile: IManagedMediaProfile;
  /** Optional internal server-to-S3 endpoint (e.g. `http://garage:3900/`); defaults to `profile.endpoint`. */
  readonly internalEndpoint?: string;
  /** Optional public HTTPS S3 endpoint for browser presigned PUT URLs; defaults to `profile.endpoint`. */
  readonly presignEndpoint?: string;
  /** Optional SigV4 signing region (defaults to `'auto'`). */
  readonly region?: string;
  /** Optional fallback S3 credentials if not supplied on the provider connector. */
  readonly credentials?: IS3Credentials;
  /** Allow `http:` for `profile.endpoint` and `profile.publicBase` (e.g. local development/tests). Defaults to `false`. */
  readonly allowInsecureEndpoints?: boolean;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/** Extracts and validates a strong unquoted ETag version token. */
export function mediaVersion(value: string | null): string {
  const plain = value?.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  if (!plain || !VERSION_RE.test(plain)) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return plain;
}

/** Parses and validates a single HTTP `Range: bytes=...` header against the exact asset size. */
export function mediaRange(header: string | undefined, size: number): IMediaByteRange | null {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  let end = match[1] && match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    throw new IdentityError('INVALID_REQUEST');
  }
  end = Math.min(end, size - 1);
  return { offset: start, length: end - start + 1 };
}

/** Decodes an S3 base64 `x-amz-checksum-sha256` header into a 64-char lowercase hex string. */
export function parseS3Sha256Header(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const binary = atob(trimmed);
    if (binary.length !== 32) return null;
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytesToHex(bytes);
  } catch {
    return null;
  }
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isValidPrefix(value: string | undefined): value is string {
  return typeof value === 'string'
    && value.length > 0
    && !value.startsWith('/')
    && value.endsWith('/')
    && value === safeStoreKey(value, { allowTrailingSlash: true });
}

function bindingFingerprintSync(binding: Omit<IProjectMediaStorageBinding, 'bindingId' | 'physicalFingerprint'>): string {
  return sha256Hex(JSON.stringify([
    binding.projectId,
    binding.profileId,
    binding.endpoint,
    binding.privateBucket,
    binding.privatePrefix,
    binding.publicBucket,
    binding.publicPrefix,
    binding.publicBase,
  ]));
}

function validateProfile(profile: IManagedMediaProfile, allowHttp: boolean): IManagedMediaProfile {
  if (
    !profile
    || typeof profile !== 'object'
    || Array.isArray(profile)
    || typeof profile.id !== 'string'
    || !PROFILE_ID_RE.test(profile.id)
    || typeof profile.privateBucket !== 'string'
    || !BUCKET_RE.test(profile.privateBucket)
    || typeof profile.publicBucket !== 'string'
    || !BUCKET_RE.test(profile.publicBucket)
    || profile.privateBucket === profile.publicBucket
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return {
    id: profile.id,
    endpoint: normalizeEndpointUrl(profile.endpoint, allowHttp),
    privateBucket: profile.privateBucket,
    publicBucket: profile.publicBucket,
    publicBase: normalizeEndpointUrl(profile.publicBase, allowHttp),
  };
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

  readonly #now: () => number;

  constructor(config: IS3MediaStorageConfig) {
    const { binding } = config;
    if (
      !binding
      || !BUCKET_RE.test(binding.privateBucket)
      || !BUCKET_RE.test(binding.publicBucket)
      || binding.privateBucket === binding.publicBucket
      || !isValidPrefix(binding.privatePrefix)
      || !isValidPrefix(binding.publicPrefix)
    ) {
      throw new IdentityError('INVALID_CONFIG');
    }
    if (
      binding.projectId !== config.projectId
      || bindingFingerprintSync(binding) !== binding.physicalFingerprint
    ) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    this.projectId = config.projectId;
    this.bindingId = binding.bindingId;
    this.physicalFingerprint = binding.physicalFingerprint;
    this.sourceKey = config.sourceKey;
    this.sourceGeneration = config.sourceGeneration;
    this.#binding = binding;
    this.#client = config.client;
    this.#now = config.now ?? Date.now;
  }

  #privateKey(key: string): string {
    return this.#binding.privatePrefix + PRIVATE_MEDIA_PREFIX + safeStoreKey(key);
  }

  #publicKey(key: string): string {
    return this.#binding.publicPrefix + safeStoreKey(key);
  }

  async issue(ticket: IMediaTicketRecord, checkpoint: () => void): Promise<IMediaUploadTicket['upload']> {
    const at = this.#now();
    if (ticket.expiresAtMs - at < 1000) {
      throw new IdentityError('INVALID_PASS');
    }
    const headers = {
      'content-type': ticket.type,
      'if-none-match': '*',
      'cache-control': 'private, no-store',
    };
    const key = this.#privateKey(ticket.stagingKey);
    checkpoint();
    const signed = await this.#client.presignPut(this.#binding.privateBucket, key, {
      headers: { ...headers, 'content-length': String(ticket.size) },
      expiresSeconds: Math.max(1, Math.floor((ticket.expiresAtMs - at) / 1000)),
      now: new Date(at),
    });
    checkpoint();
    if (ticket.expiresAtMs <= this.#now()) {
      throw new IdentityError('INVALID_PASS');
    }
    return { method: 'PUT', url: signed, headers };
  }

  async #inspect(
    key: string,
    expected: { readonly sha256: string; readonly size: number; readonly type: string },
    checkpoint: TMediaCheckpoint,
  ): Promise<IMediaStoredBytes> {
    const physical = this.#privateKey(key);
    await checkpoint();
    const head = await this.#client.head(this.#binding.privateBucket, physical);
    await head.body?.cancel();
    if (!head.ok) {
      throw new IdentityError(head.status >= 500 ? 'IDENTITY_UNAVAILABLE' : 'FORBIDDEN');
    }
    const size = parseContentLength(head.headers.get('content-length'));
    const contentType = head.headers.get('content-type');
    if (size === null || size !== expected.size || contentType !== expected.type || size > MAX_VIDEO_BYTES) {
      throw new IdentityError('FORBIDDEN');
    }
    const version = mediaVersion(head.headers.get('etag'));
    let sha256 = parseS3Sha256Header(head.headers.get('x-amz-checksum-sha256'));
    if (!sha256) {
      await checkpoint();
      const loaded = await this.#client.get(this.#binding.privateBucket, physical, {
        ifMatch: `"${version}"`,
      });
      if (!loaded.ok || !loaded.body) {
        await loaded.body?.cancel();
        throw new IdentityError(loaded.status >= 500 ? 'IDENTITY_UNAVAILABLE' : 'FORBIDDEN');
      }
      const loadedVersion = mediaVersion(loaded.headers.get('etag'));
      const loadedSize = parseContentLength(loaded.headers.get('content-length'));
      const loadedType = loaded.headers.get('content-type');
      if (
        loadedVersion !== version
        || (loadedSize !== null && loadedSize !== expected.size)
        || (loadedType !== null && loadedType !== expected.type)
      ) {
        await loaded.body.cancel();
        throw new IdentityError('FORBIDDEN');
      }
      const streamed = await streamedSha256(loaded.body, expected.size);
      if (streamed.bytes !== expected.size) {
        throw new IdentityError('FORBIDDEN');
      }
      sha256 = streamed.sha256;
    }
    if (sha256 !== expected.sha256) {
      throw new IdentityError('FORBIDDEN');
    }
    return { version, sha256, size, type: expected.type };
  }

  inspectStage(ticket: IMediaTicketRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#inspect(ticket.stagingKey, ticket, checkpoint);
  }

  inspectSaved(asset: IMediaSavedRecord, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#inspect(asset.savedKey, asset, checkpoint);
  }

  async #verifyExistingDestination(
    bucket: string,
    key: string,
    source: IMediaStoredBytes,
    checkpoint: TMediaCheckpoint,
  ): Promise<IMediaStoredBytes> {
    await checkpoint();
    const existing = await this.#client.head(bucket, key);
    await existing.body?.cancel();
    if (!existing.ok) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const size = parseContentLength(existing.headers.get('content-length'));
    const contentType = existing.headers.get('content-type');
    if (size !== source.size || contentType !== source.type) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const version = mediaVersion(existing.headers.get('etag'));
    let sha256 = parseS3Sha256Header(existing.headers.get('x-amz-checksum-sha256'));
    if (!sha256) {
      await checkpoint();
      const loaded = await this.#client.get(bucket, key, { ifMatch: `"${version}"` });
      if (!loaded.ok || !loaded.body) {
        await loaded.body?.cancel();
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      if (mediaVersion(loaded.headers.get('etag')) !== version) {
        await loaded.body.cancel();
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      try {
        const streamed = await streamedSha256(loaded.body, source.size);
        if (streamed.bytes !== source.size) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        sha256 = streamed.sha256;
      } catch {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    }
    if (sha256 !== source.sha256) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return { ...source, version };
  }

  async #copy(
    key: string,
    source: IMediaStoredBytes,
    destination: string,
    privateDestination: boolean,
    checkpoint: TMediaCheckpoint,
  ): Promise<IMediaStoredBytes> {
    const from = this.#privateKey(key);
    const to = privateDestination ? this.#privateKey(destination) : this.#publicKey(destination);
    const targetBucket = privateDestination ? this.#binding.privateBucket : this.#binding.publicBucket;
    const cacheControl = privateDestination ? 'private, no-store' : 'public, max-age=31536000, immutable';

    await checkpoint();
    const loaded = await this.#client.get(this.#binding.privateBucket, from, {
      ifMatch: `"${source.version}"`,
    });
    if (!loaded.ok || !loaded.body) {
      await loaded.body?.cancel();
      throw new IdentityError(loaded.status >= 500 ? 'IDENTITY_UNAVAILABLE' : 'FORBIDDEN');
    }
    const loadedVersion = mediaVersion(loaded.headers.get('etag'));
    const loadedSize = parseContentLength(loaded.headers.get('content-length'));
    const loadedType = loaded.headers.get('content-type');
    const loadedChecksum = parseS3Sha256Header(loaded.headers.get('x-amz-checksum-sha256'));
    if (
      loadedVersion !== source.version
      || loadedSize !== source.size
      || loadedType !== source.type
      || (loadedChecksum !== null && loadedChecksum !== source.sha256)
    ) {
      await loaded.body.cancel();
      throw new IdentityError('FORBIDDEN');
    }

    let verifiedBytes = 0;
    let streamVerified = false;
    const hasher = createIncrementalSha256();
    const verifyingStream = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        verifiedBytes += chunk.byteLength;
        if (verifiedBytes > source.size) {
          controller.error(new IdentityError('FORBIDDEN'));
          return;
        }
        hasher.update(chunk);
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (verifiedBytes !== source.size || hasher.digestHex() !== source.sha256) {
          controller.error(new IdentityError('FORBIDDEN'));
          return;
        }
        streamVerified = true;
      },
    });

    let piped: ReadableStream<Uint8Array> | null = null;
    try {
      await checkpoint();
      piped = loaded.body.pipeThrough(verifyingStream);
      const putRes = await this.#client.put(targetBucket, to, piped, {
        contentType: source.type,
        contentLength: source.size,
        cacheControl,
        ifNoneMatch: '*',
        sha256: source.sha256,
      });
      await putRes.body?.cancel();
      if (putRes.ok) {
        if (!streamVerified || verifiedBytes !== source.size || hasher.digestHex() !== source.sha256) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const putChecksum = parseS3Sha256Header(putRes.headers.get('x-amz-checksum-sha256'));
        if (putChecksum !== null && putChecksum !== source.sha256) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        return { ...source, version: mediaVersion(putRes.headers.get('etag')) };
      }
      if (putRes.status === 412) {
        if (piped && !piped.locked) await piped.cancel();
        else if (!loaded.body.locked) await loaded.body.cancel();
        // Immutable destination already exists (e.g. retry after lost reply): verify exact bytes/checksum.
        return await this.#verifyExistingDestination(targetBucket, to, source, checkpoint);
      }
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    } catch (error) {
      if (piped && !piped.locked) await piped.cancel().catch(() => undefined);
      else if (!loaded.body.locked) await loaded.body.cancel().catch(() => undefined);
      throw error;
    }
  }

  save(plan: IMediaSaveCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#copy(plan.ticket.stagingKey, plan.source, plan.savedKey, true, checkpoint);
  }

  publish(plan: IMediaPublishCopy, checkpoint: TMediaCheckpoint): Promise<IMediaStoredBytes> {
    return this.#copy(plan.asset.savedKey, plan.source, plan.asset.finalKey, false, checkpoint);
  }

  async read(
    asset: IMediaSavedRecord,
    options: { readonly range?: string; readonly head?: boolean },
    lease: IResourceReadLease,
  ): Promise<Response> {
    const range = mediaRange(options.range, asset.size);
    await lease.confirm();
    lease.checkpoint();
    const physical = this.#privateKey(asset.savedKey);
    const res = options.head
      ? await this.#client.head(this.#binding.privateBucket, physical)
      : await this.#client.get(this.#binding.privateBucket, physical, {
        ifMatch: `"${asset.savedVersion}"`,
        ...(range ? { range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}),
      });
    if (!res.ok) {
      await res.body?.cancel();
      throw new IdentityError(res.status >= 500 ? 'IDENTITY_UNAVAILABLE' : 'FORBIDDEN');
    }

    const version = mediaVersion(res.headers.get('etag'));
    const contentType = res.headers.get('content-type');
    const contentLength = parseContentLength(res.headers.get('content-length'));
    const checksum = parseS3Sha256Header(res.headers.get('x-amz-checksum-sha256'));

    if (options.head) {
      await res.body?.cancel();
      if (
        res.status !== 200
        || version !== asset.savedVersion
        || contentLength !== asset.size
        || contentType !== asset.type
        || (checksum !== null && checksum !== asset.sha256)
      ) {
        throw new IdentityError('FORBIDDEN');
      }
    } else {
      const expectedStatus = range ? 206 : 200;
      const expectedLength = range ? range.length : asset.size;
      const expectedContentRange = range
        ? `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.size}`
        : null;
      if (
        res.status !== expectedStatus
        || !res.body
        || version !== asset.savedVersion
        || contentType !== asset.type
        || contentLength !== expectedLength
        || (expectedContentRange !== null && res.headers.get('content-range') !== expectedContentRange)
        || (checksum !== null && checksum !== asset.sha256)
      ) {
        await res.body?.cancel();
        throw new IdentityError('FORBIDDEN');
      }
    }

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
    return new Response(options.head ? null : res.body, {
      status: range ? 206 : 200,
      headers,
    });
  }

  publicUrl(finalKey: string): string {
    return `${this.#binding.publicBase.replace(/\/$/, '')}/${safeStoreKey(finalKey).split('/').map(encodeURIComponent).join('/')}`;
  }
}

async function boundedJson(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > PREVIEW_MAX_BYTES) {
        throw new IdentityError('FORBIDDEN');
      }
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

/** Reads a primary-owned preview document from the private S3 bucket with bounded JSON parsing. */
export function s3MediaPreviewReader(
  client: S3Client,
  bucket: string,
  privatePrefix: string,
): (target: IPreviewTarget, ownership: IResourceOwnership) => Promise<unknown> {
  return async (target: IPreviewTarget, ownership: IResourceOwnership): Promise<unknown> => {
    const readDoc = async (key: string): Promise<Record<string, unknown>> => {
      const physical = privatePrefix + key;
      const head = await client.head(bucket, physical);
      await head.body?.cancel();
      if (!head.ok) throw new IdentityError('FORBIDDEN');
      const size = parseContentLength(head.headers.get('content-length'));
      if (size === null || size > PREVIEW_MAX_BYTES) throw new IdentityError('FORBIDDEN');
      const etag = mediaVersion(head.headers.get('etag'));
      const res = await client.get(bucket, physical, { ifMatch: `"${etag}"` });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new IdentityError('FORBIDDEN');
      }
      if (mediaVersion(res.headers.get('etag')) !== etag) {
        await res.body.cancel();
        throw new IdentityError('FORBIDDEN');
      }
      const document = await boundedJson(res.body);
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new IdentityError('FORBIDDEN');
      }
      return document as Record<string, unknown>;
    };
    const meta = await readDoc(metaPath(target.kind, target.page));
    if (meta.scopeId !== ownership.scopeId || meta.accessVersion !== ownership.accessVersion) {
      throw new IdentityError('FORBIDDEN');
    }
    return readDoc(previewDocPath(target));
  };
}

/**
 * Portable `IMediaStorageBackend` backed by any S3-compatible object store (Garage, MinIO, AWS S3, R2).
 */
export class S3MediaStorageBackend implements IMediaStorageBackend {
  readonly #profile: IManagedMediaProfile;

  readonly #internalEndpoint: string;

  readonly #presignEndpoint: string;

  readonly #region?: string;

  readonly #fallbackCredentials?: IS3Credentials;

  readonly #allowHttp: boolean;

  readonly #fetch?: typeof fetch;

  readonly #now?: () => number;

  constructor(config: IS3MediaBackendConfig) {
    const allowHttp = config.allowInsecureEndpoints === true;
    this.#profile = validateProfile(config.profile, allowHttp);
    this.#internalEndpoint = config.internalEndpoint !== undefined
      ? normalizeEndpointUrl(config.internalEndpoint, true)
      : this.#profile.endpoint;
    this.#presignEndpoint = config.presignEndpoint !== undefined
      ? normalizeEndpointUrl(config.presignEndpoint, allowHttp)
      : this.#profile.endpoint;
    this.#region = config.region;
    this.#fallbackCredentials = config.credentials;
    this.#allowHttp = allowHttp;
    this.#fetch = config.fetch;
    this.#now = config.now;
  }

  async #resolve(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<{ readonly credentials: IS3Credentials }> {
    if (!binding || !source.sourceKey) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const content = providers.filter(
      (one) => one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3',
    );
    const pub = providers.filter(
      (one) => one.store === 'media' && one.connector.transport === 's3',
    );
    const web = providers.filter(
      (one) => one.store === 'media' && one.connector.transport === 'web',
    );
    if (content.length !== 1 || pub.length !== 1 || web.length !== 1) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const working = content[0].connector as IS3Connector;
    const published = pub[0].connector as IS3Connector;
    const publicBase = normalizeEndpointUrl(
      web[0].connector.transport === 'web' ? web[0].connector.url : '',
      this.#allowHttp,
    );
    const workingEndpoint = normalizeEndpointUrl(working.endpoint, true);
    const publishedEndpoint = normalizeEndpointUrl(published.endpoint, true);
    const allowedEndpoints = new Set([this.#profile.endpoint, this.#internalEndpoint]);
    const credentials = working.credentials ?? this.#fallbackCredentials;
    if (
      !allowedEndpoints.has(workingEndpoint)
      || !allowedEndpoints.has(publishedEndpoint)
      || working.bucket !== this.#profile.privateBucket
      || published.bucket !== this.#profile.publicBucket
      || !credentials
      || !credentials.accessKeyId
      || !credentials.secretAccessKey
      || !isValidPrefix(working.prefix)
      || !isValidPrefix(published.prefix)
      || publicBase !== new URL(published.prefix, this.#profile.publicBase).toString()
    ) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }

    if (
      binding.projectId !== source.project.id
      || source.project.storage.prefix !== binding.privatePrefix
      || (source.project.storage.bucket !== null && source.project.storage.bucket !== this.#profile.privateBucket)
      || binding.profileId !== this.#profile.id
      || binding.endpoint !== this.#profile.endpoint
      || binding.privateBucket !== this.#profile.privateBucket
      || binding.publicBucket !== this.#profile.publicBucket
      || binding.privatePrefix !== working.prefix
      || binding.publicPrefix !== published.prefix
      || binding.publicBase !== publicBase
      || (await mediaStorageFingerprint(binding)) !== binding.physicalFingerprint
    ) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return { credentials };
  }

  async open(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<IMediaBackendOpen> {
    const { credentials } = await this.#resolve(source, providers, binding);
    const client = new S3Client({
      internalEndpoint: this.#internalEndpoint,
      presignEndpoint: this.#presignEndpoint,
      credentials,
      region: this.#region,
      fetch: this.#fetch,
      now: this.#now,
    });
    const storage = new S3MediaStorage({
      projectId: source.project.id,
      sourceKey: source.sourceKey!,
      sourceGeneration: source.sourceGeneration,
      binding,
      client,
      now: this.#now,
    });
    return {
      storage,
      readPreview: s3MediaPreviewReader(client, binding.privateBucket, binding.privatePrefix),
    };
  }

  async available(
    source: IResourceCatalogueSource,
    providers: readonly IStoreConnector[],
    binding: IProjectMediaStorageBinding,
  ): Promise<boolean> {
    try {
      await this.#resolve(source, providers, binding);
      return true;
    } catch {
      return false;
    }
  }
}
