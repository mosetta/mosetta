import { timingSafeEqual } from 'node:crypto';
import { EMPTY_SHA256_HEX, S3SigV4Signer, S3_UNSIGNED_PAYLOAD } from '@mosetta/s3-media/http';
import { verifyPresigned } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import type { FsMediaStore, IFsMediaConfig, IFsWriteOptions } from './fsMedia';
import { target, validateBucket } from './objectFiles';
import { retainedMetadata } from './objectMetadata';
import type { ITarget } from './objectFiles';

interface IRequestTarget extends ITarget {
  readonly query: URLSearchParams;
}

function parse(request: Request): IRequestTarget | null {
  try {
    const url = new URL(request.url);
    const [bucket, ...parts] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    const query = url.searchParams;
    validateBucket(bucket);
    if (parts.some(segment => segment.includes('/'))) return null;
    const key = parts.join('/');
    const list = request.method === 'GET' && query.get('list-type') === '2';
    if (!key && parts.length <= 1 && (list || (request.method === 'HEAD' && !query.size))) {
      return { bucket, key, query };
    }
    return { ...target(bucket, key), query };
  } catch {
    // safe: invalid URI escapes, bucket names and key segments never reach the filesystem.
    return null;
  }
}

function validQuery(query: URLSearchParams): boolean {
  const names = ['Algorithm', 'Credential', 'Date', 'Expires', 'SignedHeaders', 'Signature'];
  return query.size === names.length && names.every(name => query.has(`X-Amz-${name}`));
}

async function verifyHeader(req: Request, credentials: IS3Credentials, now: Date): Promise<boolean> {
  const auth = req.headers.get('authorization');
  const hash = req.headers.get('x-amz-content-sha256');
  const date = req.headers.get('x-amz-date') ?? '';
  if (!auth || !hash || !/^\d{8}T\d{6}Z$/.test(date)) return false;
  const signedAt = new Date(date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!(Math.abs(signedAt.getTime() - now.getTime()) <= 900_000)) return false;
  if (req.method !== 'PUT' && hash !== EMPTY_SHA256_HEX) return false;
  if (hash !== S3_UNSIGNED_PAYLOAD && !/^[0-9a-f]{64}$/.test(hash)) return false;
  // Verify the HMAC before accepting a stream. The staged file checks the payload hash before commit.
  const signature = await S3SigV4Signer.signRequest({
    method: req.method, url: req.url, credentials, now: signedAt, payloadHash: hash,
  });
  const expected = Buffer.from(signature.Authorization);
  const given = Buffer.from(auth);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function writeOptions(headers: Headers): IFsWriteOptions | null {
  const none = headers.get('if-none-match');
  if (none !== null && none !== '*') return null;
  const length = headers.has('content-length') ? Number(headers.get('content-length')) : undefined;
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) return null;
  const sha256 = headers.get('x-amz-content-sha256');
  return {
    contentType: headers.get('content-type') ?? undefined,
    cacheControl: headers.get('cache-control') ?? undefined,
    contentLength: length,
    ifMatch: headers.get('if-match') ?? undefined,
    ifNoneMatch: none ?? undefined,
    sha256: sha256 && sha256 !== S3_UNSIGNED_PAYLOAD ? sha256 : undefined,
    checksum: headers.get('x-amz-checksum-sha256') ?? undefined,
    contentMd5: headers.get('content-md5') ?? undefined,
  };
}

function status(code: number): Response {
  return new Response(null, { status: code });
}

export class ObjectGateway {
  constructor(
    private readonly store: FsMediaStore,
    private readonly config: IFsMediaConfig,
  ) {}

  async handle(request: Request, external: boolean): Promise<Response> {
    const result = parse(request);
    if (!result || request.headers.has('x-amz-copy-source')) return status(400);
    const { key, query } = result;
    const now = new Date(this.config.now?.() ?? Date.now());
    if (external || query.has('X-Amz-Signature')) {
      if (!key || !['PUT', 'GET'].includes(request.method) || !validQuery(query)) return status(403);
      const lookup = (id: string): string | null => id === this.config.credentials.accessKeyId ? this.config.credentials.secretAccessKey : null;
      if (!await verifyPresigned(request, lookup, now)) return status(403);
    } else {
      if (key && query.size > 0) return status(400);
      if (!await this.authorized(request, result, now)) return status(403);
    }
    return this.dispatch(request, result);
  }

  private async authorized(request: Request, object: ITarget, now: Date): Promise<boolean> {
    const { credentials, readOnly } = this.config;
    if (await verifyHeader(request, credentials, now)) return true;
    if (!readOnly || !readOnly.buckets.includes(object.bucket)) return false;
    if (request.method !== 'HEAD' && !(request.method === 'GET' && object.key)) return false;
    return verifyHeader(request, readOnly.credentials, now);
  }

  private async dispatch(request: Request, { bucket, key, query }: IRequestTarget): Promise<Response> {
    if (!key) return request.method === 'HEAD' ? status(200) : this.store.list(bucket, query);
    const headers = request.headers;
    switch (request.method) {
      case 'GET':
      case 'HEAD':
        return this.store.get(bucket, key, {
          head: request.method === 'HEAD',
          ifMatch: headers.get('if-match') ?? undefined,
          ifNoneMatch: headers.get('if-none-match') ?? undefined,
          range: headers.get('range') ?? undefined,
        });
      case 'DELETE':
        return this.store.delete(bucket, key);
      case 'PUT':
        return this.upload(request, { bucket, key, query });
      default:
        return status(405);
    }
  }

  private upload(request: Request, { bucket, key, query }: IRequestTarget): Response | Promise<Response> {
    const headers = request.headers;
    const options = writeOptions(headers);
    if (!options) return status(400);
    const metadata = this.config.layout === 'digest' ? retainedMetadata(headers) : undefined;
    if (metadata && query.has('X-Amz-Signature')) {
      const signed = new Set(query.get('X-Amz-SignedHeaders')?.split(';'));
      if (Object.keys(metadata).some(header => !signed.has(header))) return status(403);
    }
    return this.store.put(bucket, key, request.body ?? '', { ...options, metadata, signal: request.signal });
  }
}
