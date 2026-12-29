import { declareAtomicReleaseStore, RELEASE_STORE_CONTRACT_KEY } from '@mosetta/stores/release-contract';

/** Portable object-store contract for native bucket adapters (Cloudflare R2, S3/MinIO, Garage, etc.). */
export interface IObjectStoreObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag?: string;
  readonly httpMetadata?: { readonly contentType?: string; readonly cacheControl?: string };
  readonly body?: ReadableStream<Uint8Array>;
}

export interface IObjectStoreListResult {
  readonly objects: readonly {
    readonly key: string;
    readonly size: number;
    readonly etag: string;
    readonly httpEtag?: string;
    readonly uploaded?: Date | string;
  }[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface IObjectStore {
  head(key: string): Promise<IObjectStoreObject | null>;
  get(key: string, options?: { readonly onlyIf?: { readonly etagDoesNotMatch?: string; readonly etagMatches?: string } }): Promise<IObjectStoreObject | null>;
  list(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }): Promise<IObjectStoreListResult>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: {
    readonly httpMetadata?: { readonly contentType?: string; readonly cacheControl?: string };
    readonly onlyIf?: { readonly etagDoesNotMatch?: string; readonly etagMatches?: string };
  }): Promise<IObjectStoreObject | null>;
  delete(key: string): Promise<void>;
}

const escapeXml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const httpEtagOf = (obj: { readonly etag: string; readonly httpEtag?: string }): string => {
  if (typeof obj.httpEtag === 'string' && obj.httpEtag.length > 0) return obj.httpEtag;
  return obj.etag.startsWith('"') ? obj.etag : `"${obj.etag}"`;
};

const conditionEtagOf = (value: string): string => (value === '*' ? '*' : value.replace(/^W\//, '').replace(/^"|"$/g, ''));

function objectHeadersOf(obj: IObjectStoreObject): Headers {
  const headers = new Headers();
  headers.set('etag', httpEtagOf(obj));
  headers.set('content-length', String(obj.size));
  if (obj.httpMetadata?.contentType) headers.set('content-type', obj.httpMetadata.contentType);
  if (obj.httpMetadata?.cacheControl) headers.set('cache-control', obj.httpMetadata.cacheControl);
  return headers;
}

async function handleListBucket(store: IObjectStore, url: URL): Promise<Response> {
  const prefix = url.searchParams.get('prefix') ?? '';
  const cursor = url.searchParams.get('continuation-token') ?? undefined;
  const listed = await store.list({ prefix, ...(cursor ? { cursor } : {}), limit: 1000 });
  const items = listed.objects
    .map((obj) => {
      const lm = obj.uploaded instanceof Date
        ? `<LastModified>${escapeXml(obj.uploaded.toISOString())}</LastModified>`
        : typeof obj.uploaded === 'string' && obj.uploaded
          ? `<LastModified>${escapeXml(obj.uploaded)}</LastModified>`
          : '';
      return `<Contents><Key>${escapeXml(obj.key)}</Key><Size>${obj.size}</Size><ETag>${escapeXml(httpEtagOf(obj))}</ETag>${lm}</Contents>`;
    })
    .join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${items}<IsTruncated>${listed.truncated ? 'true' : 'false'}</IsTruncated>${listed.truncated && listed.cursor ? `<NextContinuationToken>${escapeXml(listed.cursor)}</NextContinuationToken>` : ''}</ListBucketResult>`;
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8' } });
}

async function handleGetObject(store: IObjectStore, key: string, request: Request): Promise<Response> {
  const ifNoneMatch = request.headers.get('if-none-match');
  const ifMatch = request.headers.get('if-match');
  const onlyIf = ifNoneMatch ? { etagDoesNotMatch: conditionEtagOf(ifNoneMatch) }
    : ifMatch ? { etagMatches: conditionEtagOf(ifMatch) } : undefined;
  const obj = await store.get(key, onlyIf ? { onlyIf } : undefined);
  if (!obj) return new Response(null, { status: 404 });
  if (obj.body === undefined) {
    return ifNoneMatch ? new Response(null, { status: 304, headers: { etag: httpEtagOf(obj) } }) : new Response(null, { status: 412 });
  }
  return new Response(obj.body, { status: 200, headers: objectHeadersOf(obj) });
}

async function handlePutObject(store: IObjectStore, key: string, request: Request): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? undefined;
  const cacheControl = request.headers.get('cache-control') ?? undefined;
  const ifNoneMatch = request.headers.get('if-none-match');
  const ifMatch = request.headers.get('if-match');
  const body = await request.arrayBuffer();
  const written = await store.put(key, body, {
    ...(contentType || cacheControl ? { httpMetadata: { ...(contentType ? { contentType } : {}), ...(cacheControl ? { cacheControl } : {}) } } : {}),
    ...(ifNoneMatch ? { onlyIf: { etagDoesNotMatch: conditionEtagOf(ifNoneMatch) } }
      : ifMatch ? { onlyIf: { etagMatches: conditionEtagOf(ifMatch) } } : {}),
  });
  return written ? new Response(null, { status: 200, headers: { etag: httpEtagOf(written) } }) : new Response(null, { status: 412 });
}

function attestMarker(key: string, response: Response): Response {
  const marker = key === RELEASE_STORE_CONTRACT_KEY || key.endsWith('/' + RELEASE_STORE_CONTRACT_KEY);
  return marker && (response.status === 200 || response.status === 404)
    ? declareAtomicReleaseStore(response) : response;
}

async function transferObject(
  store: IObjectStore, key: string, options: { request: Request; atomicReleaseWrites: boolean },
): Promise<Response> {
  const { request, atomicReleaseWrites } = options;
  const match = request.headers.get('if-match');
  const none = request.headers.get('if-none-match');
  // The bucket interface can express only one condition. Never turn an
  // invalid or weak validator into a strong match or a blind write.
  if (match !== null && none !== null) return new Response(null, { status: 400 });
  if (match !== null && (!conditionEtagOf(match) || match.startsWith('W/') || match.includes(',') || match === '"*"')) {
    return new Response(null, { status: 412 });
  }
  if (none !== null && (!none || (request.method === 'PUT' && none !== '*'))) return new Response(null, { status: 400 });
  if (request.method === 'PUT') return handlePutObject(store, key, request);
  const response = await handleGetObject(store, key, request);
  return atomicReleaseWrites ? attestMarker(key, response) : response;
}

/** Routes S3 HTTP requests targeting `target.endpoint + target.bucket + '/'` directly to `store`. */
export function objectStoreFetch(
  store: IObjectStore,
  target: { readonly endpoint: string; readonly bucket: string; readonly atomicReleaseWrites?: boolean },
  fallback: typeof fetch = fetch.bind(globalThis),
): typeof fetch {
  const baseEndpoint = target.endpoint.endsWith('/') ? target.endpoint : `${target.endpoint}/`;
  const bucketPrefix = `${baseEndpoint}${target.bucket}/`;
  const prefixPath = new URL(bucketPrefix).pathname;
  return async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!rawUrl.startsWith(bucketPrefix)) return fallback(input, init);
    const url = new URL(rawUrl);
    if (url.searchParams.has('X-Amz-Signature') || !url.pathname.startsWith(prefixPath)) return fallback(input, init);
    const request = new Request(input, init);
    const method = request.method.toUpperCase();
    const encodedPath = url.pathname.slice(prefixPath.length);
    if (method === 'GET' && encodedPath === '' && url.searchParams.get('list-type') === '2') return handleListBucket(store, url);
    if (!encodedPath) return fallback(input, init);
    const key = encodedPath.split('/').map(decodeURIComponent).join('/');
    if (method === 'HEAD') {
      const obj = await store.head(key);
      return obj ? new Response(null, { status: 200, headers: objectHeadersOf(obj) }) : new Response(null, { status: 404 });
    }
    if (method === 'GET' || method === 'PUT') return transferObject(store, key, { request, atomicReleaseWrites: target.atomicReleaseWrites === true });
    if (method === 'DELETE') {
      await store.delete(key);
      return new Response(null, { status: 204 });
    }
    return fallback(input, init);
  };
}

/** Structural type guard for native object-store bindings (e.g. R2Bucket). */
export function asNativeObjectStore(bucket: unknown): IObjectStore | null {
  const candidate = bucket as Partial<IObjectStore> | null | undefined;
  if (
    !candidate
    || typeof candidate.head !== 'function'
    || typeof candidate.get !== 'function'
    || typeof candidate.list !== 'function'
    || typeof candidate.put !== 'function'
    || typeof candidate.delete !== 'function'
  ) {
    return null;
  }
  return candidate as IObjectStore;
}

/** Parses the private bucket endpoint target from a managed media profile JSON string. */
export function privateBucketTargetOf(
  rawProfile: string | undefined,
  options?: { readonly allowInsecureEndpoint?: boolean },
): { readonly endpoint: string; readonly bucket: string } | null {
  if (!rawProfile) return null;
  try {
    const parsed = JSON.parse(rawProfile) as { endpoint?: unknown; privateBucket?: unknown };
    if (typeof parsed?.endpoint !== 'string' || typeof parsed.privateBucket !== 'string') return null;
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(parsed.privateBucket)) return null;
    const url = new URL(parsed.endpoint);
    const allowedProtocol = url.protocol === 'https:' || (options?.allowInsecureEndpoint === true && url.protocol === 'http:');
    if (!allowedProtocol || url.username || url.password || url.search || url.hash) return null;
    return { endpoint: url.toString().replace(/\/?$/, '/'), bucket: parsed.privateBucket };
  } catch {
    // fallback: malformed media profile JSON disables direct native bucket routing
    return null;
  }
}
