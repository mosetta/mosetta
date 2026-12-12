import { createHash } from 'node:crypto';
import { AppError, Errors } from '@mosetta/core';
import { ErrorGate } from '@mosetta/core/internal';
import { MAX_PRESIGN_SECONDS, verifyPresigned } from '@mosetta/stores';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_SHA256_HEX,
  S3_UNSIGNED_PAYLOAD,
  S3Client,
  S3MediaConfigError,
  S3MediaError,
  S3MediaIntegrityError,
  S3MediaKeyCodec,
  S3MediaRequestError,
  S3MediaTicketError,
  S3MediaUpstreamError,
  S3ObjectClient,
  S3SigV4Signer,
} from '../src/s3Media';

const CREDS = { accessKeyId: 'AKIA_UNIT_KEY', secretAccessKey: 'SECRET_UNIT_KEY_XYZ' };

describe('S3MediaError hierarchy and ErrorGate integration', () => {
  it('derives every domain error from S3MediaError -> AppError with proper exposure, status, retryable, and causal chain', () => {
    const rootCause = new Error('socket hang up');

    const configErr = new S3MediaConfigError('bad endpoint', { parentError: rootCause });
    expect(configErr).toBeInstanceOf(S3MediaError);
    expect(configErr).toBeInstanceOf(AppError);
    expect(AppError.isAppError<S3MediaConfigError>(configErr, 'S3_MEDIA_CONFIG_ERROR')).toBe(true);
    expect(configErr.code).toBe('INVALID_CONFIG');
    expect(configErr.status).toBe(500);
    expect(configErr.exposure).toBe('internal');
    expect(configErr.retryable).toBe(false);
    expect(Errors.chain(configErr)).toEqual([configErr, rootCause]);

    const normalizedInternal = ErrorGate.normalize(configErr);
    expect(normalizedInternal.payload.status).toBe(500);
    expect(normalizedInternal.payload.code).toBe('S3_MEDIA_CONFIG_ERROR');
    expect(normalizedInternal.payload.message).toBe('The media storage configuration is invalid');
    expect(normalizedInternal.payload.message).not.toContain('bad endpoint');

    const requestErr = new S3MediaRequestError('bad range', { details: { header: 'bytes=x-y' } });
    expect(AppError.isAppError<S3MediaRequestError>(requestErr, 'S3_MEDIA_REQUEST_ERROR')).toBe(true);
    const normalizedPublic = ErrorGate.normalize(requestErr);
    expect(normalizedPublic.payload).toEqual({
      status: 400,
      code: 'S3_MEDIA_REQUEST_ERROR',
      message: 'bad range',
      retryable: false,
      details: { header: 'bytes=x-y' },
    });

    const ticketErr = new S3MediaTicketError('ticket expired');
    expect(ticketErr).toMatchObject({
      appErrorType: 'S3_MEDIA_TICKET_EXPIRED',
      code: 'INVALID_PASS',
      status: 401,
      exposure: 'public',
      retryable: false,
    });

    const forbiddenIntegrity = new S3MediaIntegrityError('sha mismatch');
    expect(forbiddenIntegrity).toMatchObject({
      appErrorType: 'S3_MEDIA_INTEGRITY_ERROR',
      code: 'FORBIDDEN',
      status: 403,
      exposure: 'public',
      retryable: false,
    });

    const unavailableIntegrity = new S3MediaIntegrityError('destination tampered', { code: 'IDENTITY_UNAVAILABLE' });
    expect(unavailableIntegrity).toMatchObject({
      appErrorType: 'S3_MEDIA_INTEGRITY_ERROR',
      code: 'IDENTITY_UNAVAILABLE',
      status: 503,
      exposure: 'internal',
      retryable: false,
    });

    const upstream503 = S3MediaUpstreamError.fromStatus('GET', 503);
    expect(upstream503).toMatchObject({
      appErrorType: 'S3_MEDIA_UPSTREAM_ERROR',
      code: 'IDENTITY_UNAVAILABLE',
      status: 503,
      upstreamStatus: 503,
      exposure: 'internal',
      retryable: true,
    });

    const upstream404 = S3MediaUpstreamError.fromStatus('HEAD', 404);
    expect(upstream404).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      upstreamStatus: 404,
      exposure: 'public',
      retryable: false,
    });

    const netErr = S3MediaUpstreamError.network('PUT', rootCause);
    expect(netErr.retryable).toBe(true);
    expect(netErr.parentError).toBe(rootCause);
  });
});

describe('S3SigV4Signer edge cases', () => {
  it('validates and normalizes endpoint URLs strictly', () => {
    expect(S3SigV4Signer.normalizeEndpointUrl('https://s3.example.com', false)).toBe('https://s3.example.com/');
    expect(S3SigV4Signer.normalizeEndpointUrl('http://garage:3900', true)).toBe('http://garage:3900/');
    expect(() => S3SigV4Signer.normalizeEndpointUrl('http://garage:3900', false)).toThrow(S3MediaConfigError);
    expect(() => S3SigV4Signer.normalizeEndpointUrl('', true)).toThrow(S3MediaConfigError);
    expect(() => S3SigV4Signer.normalizeEndpointUrl('not a url', true)).toThrow(S3MediaConfigError);
    expect(() => S3SigV4Signer.normalizeEndpointUrl('https://user:pass@s3.example.com/', true)).toThrow(S3MediaConfigError);
    expect(() => S3SigV4Signer.normalizeEndpointUrl('https://s3.example.com/?a=1', true)).toThrow(S3MediaConfigError);
    expect(() => S3SigV4Signer.normalizeEndpointUrl('https://s3.example.com/#frag', true)).toThrow(S3MediaConfigError);

    const failed = S3SigV4Signer.tryNormalizeEndpointUrl('ftp://s3.example.com/', true);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error).toBeInstanceOf(S3MediaConfigError);
    }
  });

  it('signs requests with custom region, special RFC 3986 path chars, and sorted query params', async () => {
    const fixedDate = new Date(Date.UTC(2026, 10, 24, 15, 30, 45));
    const headers = await S3SigV4Signer.signRequest({
      method: 'get',
      url: 'https://s3.example.com/my-bucket/dir/file!name\'(1)*a%20b.png?z=2&a=2&a=1',
      credentials: CREDS,
      region: 'eu-central-1',
      payloadHash: EMPTY_SHA256_HEX,
      now: fixedDate,
    });

    expect(headers['x-amz-date']).toBe('20261124T153045Z');
    expect(headers['x-amz-content-sha256']).toBe(EMPTY_SHA256_HEX);
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_UNIT_KEY\/20261124\/eu-central-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it('rejects malformed URLs and invalid percent-encoding during signing', async () => {
    await expect(S3SigV4Signer.signRequest({
      method: 'GET',
      url: '::not-a-url::',
      credentials: CREDS,
    })).rejects.toBeInstanceOf(S3MediaRequestError);

    await expect(S3SigV4Signer.signRequest({
      method: 'GET',
      url: 'https://s3.example.com/bucket/%E0%A4%A',
      credentials: CREDS,
    })).rejects.toBeInstanceOf(S3MediaRequestError);
  });

  it('presigns URLs with normalized headers, strips host override, and enforces TTL bounds', async () => {
    const fixedDate = new Date(Date.UTC(2026, 10, 24, 15, 30, 45));
    const presigned = await S3SigV4Signer.presignUrl({
      method: 'PUT',
      url: 'https://s3.example.com/bucket/path/photo%20(1).png',
      credentials: CREDS,
      headers: {
        Host: 'evil.example.com',
        'Content-Type': '  image/png  ',
        'X-Custom': 'val',
      },
      expiresSeconds: 120.9,
      now: fixedDate,
    });

    const parsed = new URL(presigned);
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host;x-custom');

    const req = new Request(presigned, {
      method: 'PUT',
      headers: { 'content-type': 'image/png', 'x-custom': 'val' },
    });
    const verified = await verifyPresigned(
      req,
      (keyId) => (keyId === CREDS.accessKeyId ? CREDS.secretAccessKey : null),
      fixedDate,
    );
    expect(verified).toEqual({ accessKeyId: CREDS.accessKeyId });

    for (const badExpires of [0, -10, Number.NaN, MAX_PRESIGN_SECONDS + 1]) {
      await expect(S3SigV4Signer.presignUrl({
        method: 'PUT',
        url: 'https://s3.example.com/bucket/key',
        credentials: CREDS,
        expiresSeconds: badExpires,
      })).rejects.toBeInstanceOf(S3MediaRequestError);
    }
  });
});

describe('S3Client / S3ObjectClient transport and error propagation', () => {
  it('validates credentials/bucket and handles split endpoints, PUT payload hashes, DELETE, and transport errors', async () => {
    expect(S3ObjectClient).toBe(S3Client);
    expect(() => new S3Client({
      internalEndpoint: 'http://garage:3900/',
      credentials: { accessKeyId: '', secretAccessKey: 'x' },
    })).toThrow(S3MediaConfigError);

    const seen: Array<{ readonly method: string; readonly url: string; readonly headers: Headers }> = [];
    const mockFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ method: init?.method ?? 'GET', url, headers: new Headers(init?.headers) });
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const client = new S3Client({
      internalEndpoint: 'http://garage:3900',
      presignEndpoint: 'https://public-s3.example.com',
      credentials: CREDS,
      region: '  us-east-1  ',
      fetch: mockFetch,
      now: () => Date.UTC(2026, 10, 24, 12, 0, 0),
    });

    expect(client.region).toBe('us-east-1');
    expect(client.objectUrl('bucket', 'a/b c.txt', 'internal')).toBe('http://garage:3900/bucket/a/b%20c.txt');
    expect(client.objectUrl('bucket', 'a/b c.txt', 'presign')).toBe('https://public-s3.example.com/bucket/a/b%20c.txt');
    expect(() => client.objectUrl('', 'k')).toThrow(S3MediaConfigError);
    expect(() => client.objectUrl('bucket', 'docs//page')).toThrow();
    expect(() => client.objectUrl('bucket', 'docs/./page', 'presign')).toThrow();
    expect(client.objectUrl('bucket', 'docs/%2F.json')).toBe('http://garage:3900/bucket/docs/%252F.json');

    // Buffer PUT hashes body by default
    const body = new TextEncoder().encode('hello world');
    await client.put('bucket', 'hello.txt', body, { contentType: 'text/plain', ifNoneMatch: '*' });
    expect(seen[0].headers.get('x-amz-content-sha256')).toBe(createHash('sha256').update(body).digest('hex'));
    expect(seen[0].headers.get('content-length')).toBe(String(body.byteLength));
    expect(seen[0].headers.get('if-none-match')).toBe('*');

    // Unsigned payload override
    await client.putObject({ bucket: 'bucket', key: 'unsigned.txt', body, options: { unsignedPayload: true } });
    expect(seen[1].headers.get('x-amz-content-sha256')).toBe(S3_UNSIGNED_PAYLOAD);

    // DELETE
    await client.delete('bucket', 'hello.txt');
    expect(seen[2].method).toBe('DELETE');
    expect(seen[2].headers.get('x-amz-content-sha256')).toBe(EMPTY_SHA256_HEX);
  });

  it('wraps raw fetch rejections into retryable S3MediaUpstreamError while letting AppError pass through', async () => {
    const netFailure = new TypeError('fetch failed');
    const failingClient = new S3Client({
      internalEndpoint: 'http://garage:3900/',
      credentials: CREDS,
      fetch: vi.fn(() => Promise.reject(netFailure)),
    });

    const caughtNet = await failingClient.head('bucket', 'k').catch((e: unknown) => e);
    expect(caughtNet).toBeInstanceOf(S3MediaUpstreamError);
    expect(caughtNet).toMatchObject({
      code: 'IDENTITY_UNAVAILABLE',
      status: 503,
      retryable: true,
      parentError: netFailure,
    });

    const domainErr = new S3MediaIntegrityError('stream corrupted', { code: 'FORBIDDEN' });
    const appErrorClient = new S3Client({
      internalEndpoint: 'http://garage:3900/',
      credentials: CREDS,
      fetch: vi.fn(() => Promise.reject(domainErr)),
    });
    const caughtDomain = await appErrorClient.head('bucket', 'k').catch((e: unknown) => e);
    expect(caughtDomain).toBe(domainErr);
  });
});

describe('S3MediaKeyCodec parsing edge cases', () => {
  it('parses ETags, HTTP byte ranges, base64 SHA-256 headers, and content lengths', () => {
    expect(S3MediaKeyCodec.parseVersion('"abc-123"')).toBe('abc-123');
    expect(S3MediaKeyCodec.parseVersion('plain_etag.1')).toBe('plain_etag.1');
    expect(() => S3MediaKeyCodec.parseVersion(null)).toThrow(S3MediaUpstreamError);
    expect(() => S3MediaKeyCodec.parseVersion('""')).toThrow(S3MediaUpstreamError);
    expect(() => S3MediaKeyCodec.parseVersion('bad etag!')).toThrow(S3MediaUpstreamError);

    expect(S3MediaKeyCodec.parseRange(undefined, 100)).toBeNull();
    expect(S3MediaKeyCodec.parseRange('bytes=0-9', 100)).toEqual({ offset: 0, length: 10 });
    expect(S3MediaKeyCodec.parseRange('bytes=90-', 100)).toEqual({ offset: 90, length: 10 });
    expect(S3MediaKeyCodec.parseRange('bytes=-15', 100)).toEqual({ offset: 85, length: 15 });
    expect(S3MediaKeyCodec.parseRange('bytes=95-999', 100)).toEqual({ offset: 95, length: 5 });
    expect(() => S3MediaKeyCodec.parseRange('bytes=-', 100)).toThrow(S3MediaRequestError);
    expect(() => S3MediaKeyCodec.parseRange('bytes=50-10', 100)).toThrow(S3MediaRequestError);
    expect(() => S3MediaKeyCodec.parseRange('bytes=100-105', 100)).toThrow(S3MediaRequestError);
    expect(() => S3MediaKeyCodec.parseRange('items=0-5', 100)).toThrow(S3MediaRequestError);

    const sample = new Uint8Array([1, 2, 3, 4]);
    const validBase64 = createHash('sha256').update(sample).digest('base64');
    const expectedHex = createHash('sha256').update(sample).digest('hex');
    expect(S3MediaKeyCodec.parseSha256Header(`  ${validBase64}  `)).toBe(expectedHex);
    expect(S3MediaKeyCodec.parseSha256Header(null)).toBeNull();
    expect(S3MediaKeyCodec.parseSha256Header('   ')).toBeNull();
    expect(S3MediaKeyCodec.parseSha256Header('not!base64!!')).toBeNull();
    expect(S3MediaKeyCodec.parseSha256Header(Buffer.from('short').toString('base64'))).toBeNull();

    expect(S3MediaKeyCodec.parseContentLength(' 42 ')).toBe(42);
    expect(S3MediaKeyCodec.parseContentLength('0')).toBe(0);
    expect(S3MediaKeyCodec.parseContentLength('-1')).toBeNull();
    expect(S3MediaKeyCodec.parseContentLength('12.5')).toBeNull();
    expect(S3MediaKeyCodec.parseContentLength(null)).toBeNull();
  });
});
