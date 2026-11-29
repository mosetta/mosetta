import { MEDIA_PREFIX } from '@mosetta/content/media';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { contentObject, listContentKeys } from '@mosetta/server/devContent';
import { devManagedList, devPublicPublished } from './devContentRoutes';
import { DEV_CONTENT_PROFILE } from './devContentTypes';
import {
  CORS_HEADERS,
  CONTENT_PRIVATE_PREFIX,
  CONTENT_PUBLIC_PREFIX,
  managedContentEnv,
  PRIVATE_PREFIX,
  rawContentWrite,
  S3_PREFIX,
} from './devWorkerAuth';
import type { IDevEnv } from './devWorkerAuth';

// artifacts live in `current/`, which node replaces wholesale with two `rename`s:
// all-or-nothing, so a reader can never see a half-built tree
export const CURRENT_GENERATION = 'current';

// an S3 bucket = a STORE; code buckets map onto zones of the artifact tree
const CODE_BUCKETS: Readonly<Record<string, string>> = { 'public-code': 'public', 'private-code': 'private' };
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 40;

const CTYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
};

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

export interface IDiskKeyEntry {
  readonly Key: string;
  readonly Size: number;
  readonly ETag: string;
}

// the `disk` service serves everything as application/octet-stream — restore the type by extension
export const ctypeOf = (key: string): string => CTYPES[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';

// Decoded '%' is filename data: a second URL consumer must not reinterpret encoded traversal.
export const diskGet = (env: IDevEnv, filePath: string): Promise<Response> => (
  env.FILES!.fetch(`http://files/${filePath.split('/').map(encodeURIComponent).join('/')}`)
);

// synthesize the ETag ourselves: `disk` only provides last-modified. Unchanged files move
// between generations as hard links, so their mtime stays put — the key is stable.
export const diskEtagOf = (headers: Headers): string => `"${headers.get('last-modified') ?? ''}-${headers.get('content-length') ?? ''}"`;

/**
 * Wait for the lock to be released by POLLING the file: the `disk` service has no events, but
 * node needs no back-channel either — it only creates and removes the file.
 */
export async function waitUnlocked(env: IDevEnv): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const res = await diskGet(env, 'lock');
    if (res.status === 404) return;
    await res.arrayBuffer(); // body is not needed, but the stream must be closed
    if (Date.now() >= deadline) {
      console.warn('[mosetta dev] lock held longer than the timeout — serving the previous generation');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/**
 * URL → artifact key within a generation (same zones as in the build tree). Check order matters:
 * the content-PRIVATE base is nested inside the content-public one, and the router monolith lives
 * exactly there.
 */
export function keyFor(pathname: string): string | null {
  if (pathname.startsWith(PRIVATE_PREFIX)) return `private/${pathname.slice(PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PRIVATE_PREFIX)) return `content-private/${pathname.slice(CONTENT_PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PUBLIC_PREFIX)) return `content-public/${pathname.slice(CONTENT_PUBLIC_PREFIX.length)}`;
  if (pathname.startsWith('/')) return `public/${pathname.slice(1)}`;
  return null;
}

export async function serveObject(options: {
  readonly env: IDevEnv;
  readonly key: string;
  readonly request: Request;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}): Promise<Response | null> {
  const { env, key, request, extraHeaders = {} } = options;
  const res = await diskGet(env, `${CURRENT_GENERATION}/${key}`);
  if (!res.ok) return null;
  // for a DIRECTORY, `disk` answers 200 with a JSON listing — that is a miss for us (otherwise
  // `/` would masquerade as an artifact and rendering would never start). Files it always serves
  // as octet-stream.
  if ((res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const etag = diskEtagOf(res.headers);
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    ...extraHeaders,
    'Content-Type': ctypeOf(key),
    ETag: etag,
  };
  if (request.headers.get('if-none-match') === etag) {
    await res.arrayBuffer();
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { headers });
}

/** recursive walk: `disk` returns per-directory JSON listings, prefixes are assembled by us */
export async function listKeys(env: IDevEnv, prefix: string): Promise<IDiskKeyEntry[]> {
  const out: IDiskKeyEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    const res = await diskGet(env, `${CURRENT_GENERATION}/${rel}`);
    if (!res.ok) return;
    const entries = (await res.json()) as { name: string; type: string }[];
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const child = `${rel}${entry.name}`;
      if (entry.type === 'directory') {
        await walk(`${child}/`);
      } else if (child.startsWith(prefix)) {
        const head = await diskGet(env, `${CURRENT_GENERATION}/${child}`);
        out.push({
          Key: child,
          Size: Number(head.headers.get('content-length') ?? 0),
          ETag: diskEtagOf(head.headers),
        });
        await head.arrayBuffer();
      }
    }
  };
  await walk(prefix.slice(0, prefix.lastIndexOf('/') + 1));
  return out.sort((a, b) => a.Key.localeCompare(b.Key));
}

/** the public URL form of an upload: /media/<rel> — what an Image block's src points at in dev */
export async function serveMedia(env: IDevEnv, rel: string): Promise<Response | null> {
  if (!env.MEDIA || rel.includes('..')) return null;
  const res = await env.MEDIA.fetch(`http://media/${rel}`);
  if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const type = MEDIA_TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
  return new Response(res.body, {
    headers: { ...CORS_HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
}

/** one uploaded picture: PUT stores it, DELETE removes it, GET serves it (the S3 form) */
async function mediaObject(request: Request, rel: string, env: IDevEnv): Promise<Response> {
  if (rel.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) {
    return new Response('bad media key', { status: 400, headers: CORS_HEADERS });
  }
  const target = `http://media/${rel}`;
  if (request.method === 'PUT') {
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'PUT', body: request.body, headers: request.headers }));
    if (!res.ok) return new Response(`media: put failed (${res.status})`, { status: 500, headers: CORS_HEADERS });
    await res.arrayBuffer();
    return new Response(null, { status: 200, headers: CORS_HEADERS });
  }
  if (request.method === 'DELETE') {
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'DELETE' }));
    await res.arrayBuffer();
    return new Response(null, { status: res.ok || res.status === 404 ? 204 : 500, headers: CORS_HEADERS });
  }
  const hit = await serveMedia(env, rel);
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS_HEADERS });
}

function s3ListingResponse(bucket: string, prefix: string, contents: readonly IDiskKeyEntry[]): Response {
  return new Response(
    JSON.stringify({ Name: bucket, Prefix: prefix, IsTruncated: false, Contents: contents }),
    { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } },
  );
}

async function serveS3ContentBucket(options: {
  readonly request: Request;
  readonly env: IDevEnv;
  readonly path: string;
  readonly keyPart: string;
  readonly wantList: boolean;
  readonly prefix: string;
}): Promise<Response> {
  const { request, env, path, keyPart, wantList, prefix } = options;
  if (rawContentWrite(request, path)) {
    return new Response('Use typed content commands', { status: 403, headers: CORS_HEADERS });
  }
  if (!wantList) return contentObject(request, keyPart, managedContentEnv(env));
  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && prefix === PUBLISHED_PREFIX) {
    const published = await devPublicPublished(env);
    return s3ListingResponse('content', prefix, published.map((bare) => {
      const Key = PUBLISHED_PREFIX + bare;
      return { Key, Size: 0, ETag: `"${Key}"` };
    }));
  }
  const contents = env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && /^(pages|prefabs)\//.test(prefix)
    ? await devManagedList(env, prefix)
    : await listContentKeys(env, prefix);
  return s3ListingResponse('content', prefix, contents);
}

async function serveS3CodeBucket(options: {
  readonly request: Request;
  readonly env: IDevEnv;
  readonly bucket: string;
  readonly keyPart: string;
  readonly wantList: boolean;
  readonly prefix: string;
}): Promise<Response> {
  const { request, env, bucket, keyPart, wantList, prefix } = options;
  const zone = CODE_BUCKETS[bucket];
  if (!zone) return new Response('unknown bucket', { status: 404, headers: CORS_HEADERS });
  // the media folder of the public store is the one WRITABLE corner of the code buckets: the
  // editor's uploads land here (prod: the CDN bucket), the artifact zones stay read-only
  if (bucket === 'public-code' && keyPart.startsWith(MEDIA_PREFIX) && !wantList) {
    if (!env.MEDIA) return new Response('media folder not configured', { status: 501, headers: CORS_HEADERS });
    return mediaObject(request, keyPart.slice(MEDIA_PREFIX.length), env);
  }
  if (request.method !== 'GET') return new Response('read-only bucket', { status: 405, headers: CORS_HEADERS });
  if (wantList) {
    const contents = await listKeys(env, `${zone}/${prefix}`);
    return s3ListingResponse(bucket, prefix, contents.map((c) => ({ ...c, Key: c.Key.slice(zone.length + 1) })));
  }
  const hit = await serveObject({ env, key: `${zone}/${keyPart}`, request });
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS_HEADERS });
}

/**
 * S3-like entry (in prod this is the storage API, not the CDN — hence a separate entry in dev
 * too). A bucket = a store: code buckets read the disk's artifact zones, the `content` bucket is
 * a writable source, going through the SAME policy code as the legacy content channel. `null` —
 * not our path.
 */
export async function serveS3(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly path: string;
}): Promise<Response | null> {
  const { request, url, env, path } = options;
  if (!env.FILES || !path.startsWith(S3_PREFIX)) return null;
  const rest = path.slice(S3_PREFIX.length);
  const slash = rest.indexOf('/');
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const keyPart = slash === -1 ? '' : rest.slice(slash + 1);
  const wantList = !keyPart || keyPart.endsWith('/') || url.searchParams.has('prefix');
  const prefix = url.searchParams.get('prefix') ?? keyPart;

  if (bucket === 'content') {
    return serveS3ContentBucket({ request, env, path, keyPart, wantList, prefix });
  }
  return serveS3CodeBucket({ request, env, bucket, keyPart, wantList, prefix });
}
