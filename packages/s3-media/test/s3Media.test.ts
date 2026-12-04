import { createHash } from 'node:crypto';
import { AppError } from '@mosetta/core';
import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import { MediaBindingAllocator } from '@mosetta/media';
import { verifyPresigned } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { mediaStorageFingerprint } from '@mosetta/tenancy';
import type {
  IManagedMediaProfile,
  IMediaSavedRecord,
  IMediaTicketRecord,
  IProjectMediaStorageBinding,
  IResourceCatalogueSource,
  IResourceOwnership,
} from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  S3Client,
  S3MediaConfigError,
  S3MediaError,
  S3MediaIntegrityError,
  S3MediaPreviewReader,
  S3MediaRequestError,
  S3MediaStorage,
  S3MediaStorageBackend,
  S3MediaTicketError,
  S3MediaUpstreamError,
  Sha256StreamHasher,
} from '../src/s3Media';

interface IMockS3Object {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly cacheControl?: string;
  readonly etag: string;
  readonly checksumSha256Base64?: string;
}

function sha256HexNode(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Base64Node(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64');
}

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]);
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
    total += next.value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

class MockS3Server {
  readonly objects = new Map<string, IMockS3Object>();

  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
  }> = [];

  nextResponseOverride?: (method: string, url: URL, headers: Headers) => Response | Promise<Response> | null;

  #etagSeq = 0;

  constructor(
    readonly expectedInternalOrigin: string,
    readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string },
    readonly expectedRegion = 'auto',
    readonly includeChecksumHeader = false,
  ) {}

  #storeKey(bucket: string, key: string): string {
    return `${bucket}/${key}`;
  }

  seed(
    bucket: string,
    key: string,
    bytes: Uint8Array,
    options: {
      readonly contentType: string;
      readonly cacheControl?: string;
      readonly etag?: string;
      readonly includeChecksum?: boolean;
    },
  ): IMockS3Object {
    const etag = options.etag ?? `etag-${++this.#etagSeq}`;
    const entry: IMockS3Object = {
      bytes: new Uint8Array(bytes),
      contentType: options.contentType,
      cacheControl: options.cacheControl,
      etag,
      ...(options.includeChecksum ?? this.includeChecksumHeader
        ? { checksumSha256Base64: sha256Base64Node(bytes) }
        : {}),
    };
    this.objects.set(this.#storeKey(bucket, key), entry);
    return entry;
  }

  #verifySigV4Headers(headers: Headers): boolean {
    const auth = headers.get('authorization') ?? '';
    const date = headers.get('x-amz-date') ?? '';
    const payloadHash = headers.get('x-amz-content-sha256') ?? '';
    if (!date || !payloadHash) return false;
    const expectedPrefix = `AWS4-HMAC-SHA256 Credential=${this.credentials.accessKeyId}/${date.slice(0, 8)}/${this.expectedRegion}/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=`;
    if (!auth.startsWith(expectedPrefix)) return false;
    const sig = auth.slice(expectedPrefix.length);
    return /^[0-9a-f]{64}$/.test(sig);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const headerRecord: Record<string, string> = {};
    headers.forEach((value, key) => {
      headerRecord[key] = value;
    });
    this.requests.push({ method, url: urlStr, headers: headerRecord });

    if (this.nextResponseOverride) {
      const overridden = await this.nextResponseOverride(method, url, headers);
      if (overridden) return overridden;
    }

    if (url.origin !== this.expectedInternalOrigin) {
      return new Response('wrong origin', { status: 400 });
    }
    if (!this.#verifySigV4Headers(headers)) {
      return new Response('invalid signature', { status: 403 });
    }

    const trimmedPath = url.pathname.replace(/^\/+/, '');
    const slash = trimmedPath.indexOf('/');
    if (slash < 1) return new Response('missing bucket', { status: 400 });
    const bucket = decodeURIComponent(trimmedPath.slice(0, slash));
    const key = trimmedPath.slice(slash + 1).split('/').map(decodeURIComponent).join('/');
    const storeKey = this.#storeKey(bucket, key);
    const existing = this.objects.get(storeKey);

    if (method === 'HEAD') {
      if (!existing) return new Response(null, { status: 404 });
      const resHeaders = new Headers({
        'content-type': existing.contentType,
        'content-length': String(existing.bytes.byteLength),
        etag: `"${existing.etag}"`,
      });
      if (existing.cacheControl) resHeaders.set('cache-control', existing.cacheControl);
      if (existing.checksumSha256Base64) resHeaders.set('x-amz-checksum-sha256', existing.checksumSha256Base64);
      return new Response(null, { status: 200, headers: resHeaders });
    }

    if (method === 'GET') {
      if (!existing) return new Response(null, { status: 404 });
      const ifMatch = headers.get('if-match');
      if (ifMatch !== null && ifMatch !== `"${existing.etag}"`) {
        return new Response(null, { status: 412 });
      }
      const rangeHeader = headers.get('range');
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!match) return new Response(null, { status: 416 });
        const start = Number(match[1]);
        const end = Number(match[2]);
        if (start > end || end >= existing.bytes.byteLength) {
          return new Response(null, { status: 416 });
        }
        const slice = existing.bytes.subarray(start, end + 1);
        const resHeaders = new Headers({
          'content-type': existing.contentType,
          'content-length': String(slice.byteLength),
          'content-range': `bytes ${start}-${end}/${existing.bytes.byteLength}`,
          etag: `"${existing.etag}"`,
        });
        if (existing.checksumSha256Base64) resHeaders.set('x-amz-checksum-sha256', existing.checksumSha256Base64);
        return new Response(streamOf([slice]), { status: 206, headers: resHeaders });
      }
      const resHeaders = new Headers({
        'content-type': existing.contentType,
        'content-length': String(existing.bytes.byteLength),
        etag: `"${existing.etag}"`,
      });
      if (existing.checksumSha256Base64) resHeaders.set('x-amz-checksum-sha256', existing.checksumSha256Base64);
      return new Response(streamOf([existing.bytes]), { status: 200, headers: resHeaders });
    }

    if (method === 'PUT') {
      const ifNoneMatch = headers.get('if-none-match');
      if (ifNoneMatch === '*' && existing) {
        return new Response(null, { status: 412 });
      }
      const ifMatch = headers.get('if-match');
      if (ifMatch !== null && (!existing || ifMatch !== `"${existing.etag}"`)) {
        return new Response(null, { status: 412 });
      }
      let bodyBytes: Uint8Array;
      if (init?.body instanceof ReadableStream) {
        bodyBytes = await readAll(init.body as ReadableStream<Uint8Array>);
      } else if (init?.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (ArrayBuffer.isView(init?.body)) {
        bodyBytes = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      } else if (typeof init?.body === 'string') {
        bodyBytes = new TextEncoder().encode(init.body);
      } else {
        bodyBytes = new Uint8Array(0);
      }
      const claimedSha = headers.get('x-amz-content-sha256');
      if (claimedSha && claimedSha !== 'UNSIGNED-PAYLOAD' && sha256HexNode(bodyBytes) !== claimedSha) {
        return new Response('XAmzContentSHA256Mismatch', { status: 400 });
      }
      const stored = this.seed(bucket, key, bodyBytes, {
        contentType: headers.get('content-type') ?? 'application/octet-stream',
        cacheControl: headers.get('cache-control') ?? undefined,
      });
      const resHeaders = new Headers({ etag: `"${stored.etag}"` });
      if (stored.checksumSha256Base64) resHeaders.set('x-amz-checksum-sha256', stored.checksumSha256Base64);
      return new Response(null, { status: 200, headers: resHeaders });
    }

    if (method === 'DELETE') {
      this.objects.delete(storeKey);
      return new Response(null, { status: 204 });
    }

    return new Response('method not allowed', { status: 405 });
  };
}

async function makeFixture(options?: {
  readonly region?: string;
  readonly includeChecksumHeader?: boolean;
  readonly now?: () => number;
}) {
  const projectId = 'proj-alpha';
  const sourceKey = 'a'.repeat(64);
  const sourceGeneration = 1;
  const credentials = { accessKeyId: 'AKIA_TEST_KEY', secretAccessKey: 'SECRET_TEST_KEY_123456' };
  const internalEndpoint = 'http://garage:3900/';
  const presignEndpoint = 'https://s3.example.com/';
  const publicBaseRoot = 'https://cdn.example.com/';
  const privateBucket = 'mosetta-private';
  const publicBucket = 'mosetta-public';
  const privatePrefix = 'projects/proj-alpha/';
  const publicPrefix = 'projects/proj-alpha/';
  const publicBase = `${publicBaseRoot}${publicPrefix}`;

  const physical = {
    projectId,
    profileId: 'vps-garage',
    endpoint: presignEndpoint,
    privateBucket,
    privatePrefix,
    publicBucket,
    publicPrefix,
    publicBase,
  };
  const binding: IProjectMediaStorageBinding = {
    ...physical,
    bindingId: '11111111-1111-4111-8111-111111111111',
    physicalFingerprint: await mediaStorageFingerprint(physical),
  };
  const profile: IManagedMediaProfile = {
    id: 'vps-garage',
    endpoint: presignEndpoint,
    privateBucket,
    publicBucket,
    publicBase: publicBaseRoot,
  };

  const server = new MockS3Server(
    'http://garage:3900',
    credentials,
    options?.region ?? 'auto',
    options?.includeChecksumHeader ?? false,
  );
  const client = new S3Client({
    internalEndpoint,
    presignEndpoint,
    credentials,
    region: options?.region,
    fetch: server.fetch,
    now: options?.now,
  });
  const storage = new S3MediaStorage({
    projectId,
    sourceKey,
    sourceGeneration,
    binding,
    client,
    now: options?.now,
  });
  const providers: IStoreConnector[] = [
    {
      name: 'content-s3',
      store: 'content',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: internalEndpoint,
        bucket: privateBucket,
        prefix: privatePrefix,
        credentials,
      },
    },
    {
      name: 'media-s3',
      store: 'media',
      intent: 'read-write',
      connector: {
        transport: 's3',
        endpoint: internalEndpoint,
        bucket: publicBucket,
        prefix: publicPrefix,
        credentials,
      },
    },
    {
      name: 'media-web',
      store: 'media',
      intent: 'read',
      connector: {
        transport: 'web',
        url: publicBase,
      },
    },
  ];
  const source: IResourceCatalogueSource = {
    project: {
      id: projectId,
      namespace: 'alpha',
      subdomain: 'alpha',
      status: 'active',
      ready: true,
      mode: 'shared',
      storage: { bucket: privateBucket, prefix: privatePrefix },
      createdAt: '2026-11-24T00:00:00Z',
    },
    sourceKey,
    sourceGeneration,
    revision: 1,
  };

  const payload = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tKsAAAAASUVORK5CYII=', 'base64'));
  const payloadSha = sha256HexNode(payload);
  const ticket: IMediaTicketRecord = {
    ticketDigest: 'b'.repeat(64),
    projectId,
    resourceId: '22222222-2222-4222-8222-222222222222',
    incarnation: '33333333-3333-4333-8333-333333333333',
    accessVersion: 1,
    scopeId: 'common',
    ownerPersonId: 'person-1',
    ownerProofDigest: 'c'.repeat(64),
    continuation: {} as IMediaTicketRecord['continuation'],
    sourceKey,
    sourceGeneration,
    commandDigest: 'd'.repeat(64),
    sha256: payloadSha,
    size: payload.byteLength,
    type: 'image/png',
    stagingKey: `staging/${encodeURIComponent(projectId)}/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333`,
    finalKey: 'media/22222222-2222-4222-8222-222222222222/2026/11/abc-logo.png',
    issueOperationId: 'op-issue-1',
    publishOperationId: 'op-pub-1',
    expiresAtMs: (options?.now ? options.now() : Date.now()) + 120_000,
  };

  return {
    projectId,
    sourceKey,
    sourceGeneration,
    credentials,
    internalEndpoint,
    presignEndpoint,
    privateBucket,
    publicBucket,
    privatePrefix,
    publicPrefix,
    publicBase,
    binding,
    profile,
    providers,
    source,
    server,
    client,
    storage,
    payload,
    payloadSha,
    ticket,
  };
}

describe('streamingSha256 (portable FIPS 180-4 incremental SHA-256)', () => {
  it('discards only the expired project upload and retains completed bytes', async () => {
    const f = await makeFixture();
    const prefix = f.privatePrefix + PRIVATE_MEDIA_PREFIX;
    const stage = prefix + f.ticket.stagingKey;
    const saved = prefix + `saved/${f.projectId}/${f.ticket.resourceId}/${f.ticket.incarnation}/${f.payloadSha}`;
    f.server.seed(f.privateBucket, stage, f.payload, { contentType: 'image/png' });
    f.server.seed(f.privateBucket, saved, f.payload, { contentType: 'image/png' });
    await expect(f.storage.discardExpired({ ...f.ticket, projectId: 'other' }, true)).rejects.toThrow();
    expect(f.server.objects.has(f.privateBucket + '/' + stage)).toBe(true);
    await f.storage.discardExpired(f.ticket, false);
    expect(f.server.objects.has(f.privateBucket + '/' + stage)).toBe(false);
    expect(f.server.objects.has(f.privateBucket + '/' + saved)).toBe(true);
    await f.storage.discardExpired(f.ticket, true);
    await f.storage.discardExpired(f.ticket, true);
    expect(f.server.objects.has(f.privateBucket + '/' + saved)).toBe(false);
  });

  it('matches Node crypto.createHash("sha256") for empty, single-chunk, boundary, multi-chunk, and >64KB inputs', async () => {
    const empty = new Uint8Array(0);
    const emptyHasher = Sha256StreamHasher.create();
    expect(emptyHasher.digestHex()).toBe(sha256HexNode(empty));
    expect(await Sha256StreamHasher.hashStream(streamOf([]), 0)).toEqual({ bytes: 0, sha256: sha256HexNode(empty) });

    // Single chunk and block boundary sizes (55, 56, 63, 64, 65, 128 bytes)
    for (const length of [1, 55, 56, 63, 64, 65, 127, 128, 129]) {
      const data = new Uint8Array(length);
      for (let i = 0; i < length; i++) data[i] = (i * 37 + 13) & 0xff;
      const expected = sha256HexNode(data);
      const hasher = Sha256StreamHasher.create();
      hasher.update(new Uint8Array(0));
      hasher.update(data);
      expect(hasher.digestHex()).toBe(expected);
      // Calling digestHex twice is non-destructive
      expect(hasher.digestHex()).toBe(expected);
    }

    // Multi-chunk with non-zero byteOffset subarrays and >64KB total size (150KB)
    const large = new Uint8Array(150 * 1024 + 73);
    for (let i = 0; i < large.length; i++) large[i] = (i * 131 + 7) & 0xff;
    const expectedLarge = sha256HexNode(large);

    const chunks: Uint8Array[] = [];
    const sizes = [1, 7, 55, 64, 13, 4096, 16384, 33333];
    let offset = 0;
    let si = 0;
    while (offset < large.length) {
      const size = Math.min(sizes[si++ % sizes.length], large.length - offset);
      chunks.push(large.subarray(offset, offset + size));
      offset += size;
    }

    const multi = Sha256StreamHasher.create();
    for (const chunk of chunks) multi.update(chunk);
    expect(multi.digestHex()).toBe(expectedLarge);

    const streamed = await Sha256StreamHasher.hashStream(streamOf(chunks), large.byteLength);
    expect(streamed).toEqual({ bytes: large.byteLength, sha256: expectedLarge });
  });

  it('aborts immediately when streamed bytes exceed maxBytes without consuming trailing chunks', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const caught = await Sha256StreamHasher.hashStream(stream, 2048).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(S3MediaIntegrityError);
    expect(caught).toMatchObject({
      code: 'FORBIDDEN',
      appErrorType: 'S3_MEDIA_INTEGRITY_ERROR',
      status: 403,
    });
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it('rejects negative or non-integer maxBytes with S3MediaRequestError and cancels stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const caught = await Sha256StreamHasher.hashStream(stream, -1).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(S3MediaRequestError);
    expect(caught).toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('S3MediaStorage', () => {
  it('issue() targets presignEndpoint (not internalEndpoint) and produces a valid SigV4 presigned PUT URL', async () => {
    const fixedNow = Date.UTC(2026, 10, 24, 12, 0, 0);
    const f = await makeFixture({ now: () => fixedNow });
    const checkpoint = vi.fn();

    const upload = await f.storage.issue(f.ticket, checkpoint);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(upload.method).toBe('PUT');
    expect(upload.headers).toEqual({
      'content-type': 'image/png',
      'if-none-match': '*',
      'cache-control': 'private, no-store',
      'x-amz-checksum-sha256': sha256Base64Node(f.payload),
    });

    const signedUrl = new URL(upload.url);
    expect(signedUrl.origin).toBe('https://s3.example.com');
    expect(signedUrl.origin).not.toBe('http://garage:3900');
    expect(signedUrl.pathname).toContain(`/${f.privateBucket}/${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}`);
    expect(signedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('cache-control;content-length;content-type;host;if-none-match;x-amz-checksum-sha256');
    expect(upload.url).not.toContain(f.credentials.secretAccessKey);

    const managedUpload = await MediaBindingAllocator.presignStagingUpload({
      target: {
        endpoint: f.internalEndpoint,
        publicEndpoint: f.presignEndpoint,
        bucket: f.privateBucket,
        privatePrefix: f.privatePrefix,
        credentials: f.credentials,
      },
      ticket: f.ticket,
      checkpoint: () => undefined,
      now: () => fixedNow,
    });
    expect(managedUpload).toEqual(upload);

    const simulatedBrowserRequest = new Request(upload.url, {
      method: 'PUT',
      headers: {
        ...upload.headers,
        'content-length': String(f.ticket.size),
      },
    });
    const verified = await verifyPresigned(
      simulatedBrowserRequest,
      (keyId) => (keyId === f.credentials.accessKeyId ? f.credentials.secretAccessKey : null),
      new Date(fixedNow),
    );
    expect(verified).toEqual({ accessKeyId: f.credentials.accessKeyId });
  });

  it('issue() rejects expired or nearly expired tickets with S3MediaTicketError', async () => {
    let clock = Date.UTC(2026, 10, 24, 12, 0, 0);
    const f = await makeFixture({ now: () => clock });
    const expiredTicket: IMediaTicketRecord = { ...f.ticket, expiresAtMs: clock + 500 };

    const caughtEarly = await f.storage.issue(expiredTicket, () => undefined).catch((e: unknown) => e);
    expect(caughtEarly).toBeInstanceOf(S3MediaTicketError);
    expect(caughtEarly).toMatchObject({ code: 'INVALID_PASS', status: 401 });

    // Ticket expires while presigning (between first and second clock reads)
    const expiringMidFlight: IMediaTicketRecord = { ...f.ticket, expiresAtMs: clock + 5_000 };
    const caughtMid = await f.storage.issue(expiringMidFlight, () => {
      clock += 6_000;
    }).catch((e: unknown) => e);
    expect(caughtMid).toBeInstanceOf(S3MediaTicketError);
    expect(caughtMid).toMatchObject({ code: 'INVALID_PASS', status: 401 });
  });

  it('inspectStage() verifies size, type, ETag, and streamed SHA-256 (and uses x-amz-checksum-sha256 when present)', async () => {
    const f = await makeFixture({ includeChecksumHeader: false });
    const stagingPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${f.ticket.stagingKey}`;
    const seeded = f.server.seed(f.privateBucket, stagingPhysical, f.payload, {
      contentType: 'image/png',
      etag: 'stage-v1',
    });

    const checkpoint = vi.fn();
    const inspected = await f.storage.inspectStage(f.ticket, checkpoint);
    expect(inspected).toEqual({
      version: seeded.etag,
      sha256: f.payloadSha,
      size: f.payload.byteLength,
      type: 'image/png',
    });
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(f.server.requests.map((r) => r.method)).toEqual(['HEAD', 'GET']);
    expect(f.server.requests[1].headers['if-match']).toBe('"stage-v1"');

    // With x-amz-checksum-sha256 header present: HEAD alone suffices
    const fChecksum = await makeFixture({ includeChecksumHeader: true });
    fChecksum.server.seed(fChecksum.privateBucket, stagingPhysical, fChecksum.payload, {
      contentType: 'image/png',
      etag: 'stage-v2',
    });
    const inspectedFast = await fChecksum.storage.inspectStage(fChecksum.ticket, () => undefined);
    expect(inspectedFast.version).toBe('stage-v2');
    expect(inspectedFast.sha256).toBe(fChecksum.payloadSha);
    expect(fChecksum.server.requests.map((r) => r.method)).toEqual(['HEAD']);

    // Mismatched bytes -> S3MediaIntegrityError (FORBIDDEN)
    const badBytes = new Uint8Array(f.payload);
    badBytes[0] ^= 0xff;
    f.server.seed(f.privateBucket, stagingPhysical, badBytes, { contentType: 'image/png', etag: 'stage-bad' });
    const caughtBad = await f.storage.inspectStage(f.ticket, () => undefined).catch((e: unknown) => e);
    expect(caughtBad).toBeInstanceOf(S3MediaIntegrityError);
    expect(caughtBad).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Upstream S3 503 -> retryable S3MediaUpstreamError (IDENTITY_UNAVAILABLE)
    f.server.nextResponseOverride = () => new Response('down', { status: 503 });
    const caught503 = await f.storage.inspectStage(f.ticket, () => undefined).catch((e: unknown) => e);
    expect(caught503).toBeInstanceOf(S3MediaUpstreamError);
    expect(caught503).toMatchObject({
      code: 'IDENTITY_UNAVAILABLE',
      status: 503,
      upstreamStatus: 503,
      retryable: true,
    });
    f.server.nextResponseOverride = undefined;
  });

  it('save() copies staging -> saved once and verifies the existing destination on retry', async () => {
    const f = await makeFixture();
    const stagingPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${f.ticket.stagingKey}`;
    f.server.seed(f.privateBucket, stagingPhysical, f.payload, {
      contentType: 'image/png',
      etag: 'stage-etag-1',
    });

    const inspected = await f.storage.inspectStage(f.ticket, () => undefined);
    const savedKey = `saved/${encodeURIComponent(f.projectId)}/${f.ticket.resourceId}/${f.ticket.incarnation}/${f.payloadSha}`;
    const plan = { ticket: f.ticket, source: inspected, savedKey, copyDigest: 'e'.repeat(64) };

    const saved = await f.storage.save(plan, () => undefined);
    expect(saved.sha256).toBe(f.payloadSha);
    expect(saved.size).toBe(f.payload.byteLength);
    expect(saved.type).toBe('image/png');
    expect(saved.version).toBeTruthy();

    const savedPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${savedKey}`;
    const stored = f.server.objects.get(`${f.privateBucket}/${savedPhysical}`);
    expect(stored?.cacheControl).toBe('private, no-store');
    expect(stored?.bytes).toEqual(f.payload);

    const retried = await f.storage.save(plan, () => undefined);
    expect(retried.version).toBe(saved.version);
    expect(f.server.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1);

    // Existing bytes from outside the save path must survive a retry.
    const tampered = new Uint8Array(f.payload);
    tampered[tampered.length - 1] ^= 0x55;
    f.server.seed(f.privateBucket, savedPhysical, tampered, {
      contentType: 'image/png',
      etag: 'tampered-saved',
    });
    const caughtTampered = await f.storage.save(plan, () => undefined).catch((e: unknown) => e);
    expect(caughtTampered).toBeInstanceOf(S3MediaIntegrityError);
    expect(caughtTampered).toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.server.objects.get(`${f.privateBucket}/${savedPhysical}`)?.bytes).toEqual(tampered);
    expect(f.server.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1);

    // Upstream 500 during PUT -> retryable S3MediaUpstreamError
    f.server.objects.delete(`${f.privateBucket}/${savedPhysical}`);
    f.server.nextResponseOverride = (method) => (method === 'PUT' ? new Response('err', { status: 500 }) : null);
    const caughtPut500 = await f.storage.save(plan, () => undefined).catch((e: unknown) => e);
    expect(caughtPut500).toBeInstanceOf(S3MediaUpstreamError);
    expect(caughtPut500).toMatchObject({
      code: 'IDENTITY_UNAVAILABLE',
      upstreamStatus: 500,
      retryable: true,
    });
    f.server.nextResponseOverride = undefined;
  });

  it('save() aborts with S3MediaIntegrityError if source bytes change mid-stream', async () => {
    const f = await makeFixture();
    const stagingPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${f.ticket.stagingKey}`;
    f.server.seed(f.privateBucket, stagingPhysical, f.payload, {
      contentType: 'image/png',
      etag: 'stage-stream-1',
    });
    const inspected = await f.storage.inspectStage(f.ticket, () => undefined);
    const savedKey = `saved/${encodeURIComponent(f.projectId)}/${f.ticket.resourceId}/${f.ticket.incarnation}/${f.payloadSha}`;
    const plan = { ticket: f.ticket, source: inspected, savedKey, copyDigest: 'e'.repeat(64) };

    const corrupted = new Uint8Array(f.payload);
    corrupted[3] ^= 0xaa;
    f.server.nextResponseOverride = (method) => {
      if (method !== 'GET') return null;
      return new Response(streamOf([corrupted]), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(f.payload.byteLength),
          etag: '"stage-stream-1"',
        },
      });
    };

    const caught = await f.storage.save(plan, () => undefined).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(S3MediaIntegrityError);
    expect(caught).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('publish() copies saved -> public bucket once with immutable Cache-Control and a clean publicUrl()', async () => {
    const f = await makeFixture({ region: 'garage' });
    const savedKey = `saved/${encodeURIComponent(f.projectId)}/${f.ticket.resourceId}/${f.ticket.incarnation}/${f.payloadSha}`;
    const savedPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${savedKey}`;
    const seededSaved = f.server.seed(f.privateBucket, savedPhysical, f.payload, {
      contentType: 'image/png',
      cacheControl: 'private, no-store',
      etag: 'saved-etag-1',
    });

    const asset: IMediaSavedRecord = {
      projectId: f.projectId,
      resourceId: f.ticket.resourceId,
      incarnation: f.ticket.incarnation,
      completionOperationId: f.ticket.publishOperationId,
      sourceKey: f.sourceKey,
      sourceGeneration: f.sourceGeneration,
      savedKey,
      savedVersion: seededSaved.etag,
      sha256: f.payloadSha,
      size: f.payload.byteLength,
      type: 'image/png',
      md5: null,
      finalKey: f.ticket.finalKey,
    };

    const inspected = await f.storage.inspectSaved(asset, () => undefined);
    expect(inspected.version).toBe('saved-etag-1');

    const publishPlan = { beforePublicWrite: () => undefined, asset, source: inspected, copyDigest: 'f'.repeat(64) };
    await expect(f.storage.publish({ ...publishPlan, beforePublicWrite: () => {
      throw new Error('Public decision declined');
    } }, () => undefined)).rejects.toThrow('Public decision declined');
    expect(f.server.objects.has(f.publicBucket + '/' + f.publicPrefix + asset.finalKey)).toBe(false);
    const published = await f.storage.publish(publishPlan, () => undefined);
    expect(published.sha256).toBe(f.payloadSha);
    expect(published.version).toBeTruthy();

    const publicPhysical = `${f.publicPrefix}${asset.finalKey}`;
    const storedPub = f.server.objects.get(`${f.publicBucket}/${publicPhysical}`);
    expect(storedPub?.cacheControl).toBe('public, max-age=31536000, immutable');
    expect(storedPub?.contentType).toBe('image/png');
    expect(storedPub?.bytes).toEqual(f.payload);

    const retried = await f.storage.publish(publishPlan, () => undefined);
    expect(retried.version).toBe(published.version);

    const wrong = new Uint8Array(f.payload);
    wrong[0] ^= 0x01;
    f.server.seed(f.publicBucket, publicPhysical, wrong, {
      contentType: 'image/png',
      etag: 'wrong-pub',
    });
    await expect(f.storage.publish(publishPlan, () => undefined)).rejects.toMatchObject({
      code: 'IDENTITY_UNAVAILABLE',
    });
    expect(f.server.objects.get(`${f.publicBucket}/${publicPhysical}`)?.bytes).toEqual(wrong);
    expect(f.server.requests.filter(({ method }) => method === 'PUT')).toHaveLength(1);

    expect(f.storage.publicUrl('media/2026/my file.png')).toBe(
      'https://cdn.example.com/projects/proj-alpha/media/2026/my%20file.png',
    );
  });

  it('read() confirms lease, supports HEAD, full GET, and Range 206 with exact headers', async () => {
    const f = await makeFixture();
    const savedKey = `saved/${encodeURIComponent(f.projectId)}/${f.ticket.resourceId}/${f.ticket.incarnation}/${f.payloadSha}`;
    const savedPhysical = `${f.privatePrefix}${PRIVATE_MEDIA_PREFIX}${savedKey}`;
    f.server.seed(f.privateBucket, savedPhysical, f.payload, {
      contentType: 'image/png',
      etag: 'saved-read-1',
    });

    const asset: IMediaSavedRecord = {
      projectId: f.projectId,
      resourceId: f.ticket.resourceId,
      incarnation: f.ticket.incarnation,
      completionOperationId: f.ticket.publishOperationId,
      sourceKey: f.sourceKey,
      sourceGeneration: f.sourceGeneration,
      savedKey,
      savedVersion: 'saved-read-1',
      sha256: f.payloadSha,
      size: f.payload.byteLength,
      type: 'image/png',
      md5: null,
      finalKey: f.ticket.finalKey,
    };

    const confirm = vi.fn(() => Promise.resolve());
    const checkpoint = vi.fn();
    const lease = { confirm, checkpoint } as unknown as IResourceReadLease;

    // HEAD
    const headRes = await f.storage.read(asset, { head: true }, lease);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
    expect(headRes.headers.get('cache-control')).toBe('private, no-store');
    expect(headRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('etag')).toBe('"saved-read-1"');
    expect(headRes.headers.get('content-length')).toBe(String(f.payload.byteLength));

    // Full GET
    const fullRes = await f.storage.read(asset, {}, lease);
    expect(fullRes.status).toBe(200);
    expect(new Uint8Array(await fullRes.arrayBuffer())).toEqual(f.payload);

    // Range GET (206)
    const rangeRes = await f.storage.read(asset, { range: 'bytes=4-11' }, lease);
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 4-11/${f.payload.byteLength}`);
    expect(rangeRes.headers.get('content-length')).toBe('8');
    expect(rangeRes.headers.get('cache-control')).toBe('private, no-store');
    expect(rangeRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('etag')).toBe('"saved-read-1"');
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(f.payload.subarray(4, 12));

    // Invalid range rejects before lease confirmation
    const confirmCountBefore = confirm.mock.calls.length;
    const caughtRange = await f.storage.read(asset, { range: 'bytes=999-1000' }, lease).catch((e: unknown) => e);
    expect(caughtRange).toBeInstanceOf(S3MediaRequestError);
    expect(caughtRange).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(confirm).toHaveBeenCalledTimes(confirmCountBefore);

    // If-Match mismatch (object version changed) -> FORBIDDEN
    f.server.seed(f.privateBucket, savedPhysical, f.payload, {
      contentType: 'image/png',
      etag: 'saved-read-2',
    });
    const caughtDrift = await f.storage.read(asset, {}, lease).catch((e: unknown) => e);
    expect(caughtDrift).toBeInstanceOf(S3MediaUpstreamError);
    expect(caughtDrift).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects privateBucket === publicBucket and physical fingerprint mismatch with S3MediaError subclasses', async () => {
    const f = await makeFixture();
    const sameBucketPhysical = {
      ...f.binding,
      publicBucket: f.privateBucket,
    };
    const sameBucketBinding: IProjectMediaStorageBinding = {
      ...sameBucketPhysical,
      physicalFingerprint: await mediaStorageFingerprint(sameBucketPhysical),
    };

    expect(() => new S3MediaStorage({
      projectId: f.projectId,
      sourceKey: f.sourceKey,
      sourceGeneration: f.sourceGeneration,
      binding: sameBucketBinding,
      client: f.client,
    })).toThrow(S3MediaConfigError);

    expect(() => new S3MediaStorage({
      projectId: f.projectId,
      sourceKey: f.sourceKey,
      sourceGeneration: f.sourceGeneration,
      binding: { ...f.binding, physicalFingerprint: '0'.repeat(64) },
      client: f.client,
    })).toThrow(S3MediaIntegrityError);

    expect(() => new S3MediaStorageBackend({
      profile: { ...f.profile, publicBucket: f.privateBucket },
      internalEndpoint: f.internalEndpoint,
      fetch: f.server.fetch,
    })).toThrow(S3MediaConfigError);
  });

  it('S3MediaStorageBackend.open() and available() validate bindings, split endpoints, fallback credentials, and readPreview', async () => {
    const f = await makeFixture();
    const backend = new S3MediaStorageBackend({
      profile: f.profile,
      internalEndpoint: f.internalEndpoint,
      presignEndpoint: f.presignEndpoint,
      credentials: f.credentials,
      fetch: f.server.fetch,
    });

    expect(await backend.available(f.source, f.providers, f.binding)).toBe(true);
    expect(await backend.available(f.source, f.providers, { ...f.binding, physicalFingerprint: '0'.repeat(64) })).toBe(false);
    expect(await backend.available(f.source, [], f.binding)).toBe(false);

    const openFailed = await backend
      .open(f.source, f.providers, { ...f.binding, physicalFingerprint: '0'.repeat(64) })
      .catch((e: unknown) => e);
    expect(openFailed).toBeInstanceOf(S3MediaIntegrityError);
    expect(openFailed).toBeInstanceOf(S3MediaError);
    expect(AppError.isAnyAppError(openFailed)).toBe(true);
    expect(openFailed).toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Fallback credentials work when connector omits credentials
    const providersWithoutCreds: IStoreConnector[] = f.providers.map((p) => (
      p.connector.transport === 's3'
        ? { ...p, connector: { ...p.connector, credentials: undefined } }
        : p
    ));
    expect(await backend.available(f.source, providersWithoutCreds, f.binding)).toBe(true);

    const opened = await backend.open(f.source, f.providers, f.binding);
    const upload = await opened.storage.issue(f.ticket, () => undefined);
    expect(new URL(upload.url).origin).toBe('https://s3.example.com');

    // Seed private preview meta & draft JSON and verify readPreview reads from internalEndpoint
    f.server.seed(
      f.privateBucket,
      `${f.privatePrefix}pages/home/page.json`,
      new TextEncoder().encode(JSON.stringify({ scopeId: 'common', accessVersion: 1 })),
      { contentType: 'application/json', etag: 'meta-v1' },
    );
    f.server.seed(
      f.privateBucket,
      `${f.privatePrefix}pages/home/drafts/draft-1.json`,
      new TextEncoder().encode(JSON.stringify({ id: 'root', children: [] })),
      { contentType: 'application/json', etag: 'draft-v1' },
    );
    const ownership: IResourceOwnership = {
      projectId: f.projectId,
      resourceId: 'res-page-1',
      kind: 'page',
      lookupKey: 'pages/home',
      incarnation: 'inc-1',
      scopeId: 'common',
      accessVersion: 1,
      state: 'live',
    };
    const previewDoc = await opened.readPreview?.(
      { kind: 'pages', page: 'home', draftId: 'draft-1' },
      ownership,
    );
    expect(previewDoc).toEqual({ id: 'root', children: [] });

    // Ownership mismatch rejects with S3MediaIntegrityError (FORBIDDEN)
    const wrongOwner = await opened.readPreview?.(
      { kind: 'pages', page: 'home', draftId: 'draft-1' },
      { ...ownership, scopeId: 'other-scope' },
    ).catch((e: unknown) => e);
    expect(wrongOwner).toBeInstanceOf(S3MediaIntegrityError);
    expect(wrongOwner).toMatchObject({ code: 'FORBIDDEN' });

    // Invalid JSON in preview document rejects with S3MediaUpstreamError
    f.server.seed(
      f.privateBucket,
      `${f.privatePrefix}pages/home/drafts/bad-json.json`,
      new TextEncoder().encode('{not valid json'),
      { contentType: 'application/json', etag: 'draft-bad-json' },
    );
    const badJsonErr = await opened.readPreview?.(
      { kind: 'pages', page: 'home', draftId: 'bad-json' },
      ownership,
    ).catch((e: unknown) => e);
    expect(badJsonErr).toBeInstanceOf(S3MediaUpstreamError);
    expect(badJsonErr).toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Oversized preview JSON body rejects with S3MediaIntegrityError
    const bigBody = streamOf([new Uint8Array(64)]);
    const overLimit = await S3MediaPreviewReader.readBoundedJson(bigBody, 16).catch((e: unknown) => e);
    expect(overLimit).toBeInstanceOf(S3MediaIntegrityError);
    expect(overLimit).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('S3MediaStorageBackend rejects HTTP profile/presign endpoints unless allowInsecureEndpoints is true', async () => {
    const f = await makeFixture();
    const httpProfile: IManagedMediaProfile = {
      ...f.profile,
      endpoint: 'http://s3.local/',
      publicBase: 'http://cdn.local/',
    };

    expect(() => new S3MediaStorageBackend({ profile: httpProfile })).toThrow(S3MediaConfigError);
    expect(() => new S3MediaStorageBackend({
      profile: f.profile,
      presignEndpoint: 'http://insecure.local/',
    })).toThrow(S3MediaConfigError);

    expect(() => new S3MediaStorageBackend({
      profile: httpProfile,
      internalEndpoint: 'http://garage:3900/',
      allowInsecureEndpoints: true,
    })).not.toThrow();
  });
});
