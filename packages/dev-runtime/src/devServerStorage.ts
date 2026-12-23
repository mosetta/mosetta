// Static build files, S3-compatible local buckets, media serving, lock gating, and loopback localFetch.
import { MEDIA_PREFIX } from '@mosetta/content/media';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { contentObject, devPathOf, handleContent } from '@mosetta/server/devContent';
import { DEV_CONTENT_PROFILE, devManagedList, devPublicPublished } from './devContent';
import { serveSandboxContentObject, serveSandboxPublicDoc, withSandboxPublishedS3Entries } from './devSandbox';
import { managedContentEnv, rawContentWrite } from './devServerAuth';
import {
  CONTENT_PRIVATE_PREFIX, CONTENT_PUBLIC_PREFIX, CORS, ctypeOf, CURRENT,
  MEDIA_TYPES, PING_PATH, PRIVATE_PREFIX, S3_PREFIX, STATUS_PATH,
} from './devServerTypes';
import type { IDevEnv, IDevRuntimeState } from './devServerTypes';
import { abortableDelay, addOriginSafely } from './devUtils';
import { handleVirtualPublicContent, listS3ContentWithVirtualWorkbench, serveVirtualWorkbenchObject } from './devVirtualWorkbench';
import { toRequest } from './fetcherUtils';

const CODE_BUCKETS: Readonly<Record<string, string>> = { 'public-code': 'public', 'private-code': 'private' };
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 40;

const runtimeStates = new WeakMap<IDevEnv, IDevRuntimeState>();

export function diskGet(env: IDevEnv, filePath: string): Promise<Response> {
  return env.FILES!.fetch(`http://files/${filePath.split('/').map(encodeURIComponent).join('/')}`);
}

export async function waitUnlocked(env: IDevEnv, signal?: AbortSignal): Promise<void> {
  if (env.BUILD_STORE) {
    if (!env.BUILD_STORE.isLocked() || signal?.aborted) return;
    await env.BUILD_STORE.waitUnlocked(signal, LOCK_TIMEOUT_MS);
    if (env.BUILD_STORE.isLocked() && !signal?.aborted) console.warn('[mosetta dev] lock held longer than the timeout — serving the previous generation');
    return;
  }
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (; !signal?.aborted;) {
    const res = await diskGet(env, 'lock');
    if (res.status === 404) return;
    await res.arrayBuffer();
    if (Date.now() >= deadline) {
      console.warn('[mosetta dev] lock held longer than the timeout — serving the previous generation');
      return;
    }
    await abortableDelay(LOCK_POLL_MS, signal);
  }
}

export function keyFor(pathname: string): string | null {
  if (pathname.startsWith(PRIVATE_PREFIX)) return `private/${pathname.slice(PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PRIVATE_PREFIX)) return `content-private/${pathname.slice(CONTENT_PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PUBLIC_PREFIX)) return `content-public/${pathname.slice(CONTENT_PUBLIC_PREFIX.length)}`;
  if (pathname.startsWith('/')) return `public/${pathname.slice(1)}`;
  return null;
}

export async function serveObject(
  env: IDevEnv,
  key: string,
  options: { readonly request: Request; readonly extraHeaders?: Record<string, string> },
): Promise<Response | null> {
  const res = await diskGet(env, `${CURRENT}/${key}`);
  if (!res.ok) return null;
  if ((res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const buildSuffix = env.BUILD_STORE && (key === 'public/index.json' || key === 'private/index.json')
    ? `-b${env.BUILD_STORE.buildRevision}`
    : '';
  const etag = `"${res.headers.get('last-modified') ?? ''}-${res.headers.get('content-length') ?? ''}${buildSuffix}"`;
  const headers: Record<string, string> = {
    ...CORS,
    ...options.extraHeaders,
    'Content-Type': ctypeOf(key),
    ETag: etag,
  };
  if (options.request.headers.get('if-none-match') === etag) {
    await res.arrayBuffer();
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { headers });
}

async function listKeys(env: IDevEnv, prefix: string): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const out: { Key: string; Size: number; ETag: string }[] = [];
  const walk = async (rel: string): Promise<void> => {
    const res = await diskGet(env, `${CURRENT}/${rel}`);
    if (!res.ok) return;
    const entries = (await res.json()) as { name: string; type: string }[];
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const child = `${rel}${entry.name}`;
      if (entry.type === 'directory') {
        await walk(`${child}/`);
      } else if (child.startsWith(prefix)) {
        const head = await diskGet(env, `${CURRENT}/${child}`);
        out.push({
          Key: child,
          Size: Number(head.headers.get('content-length') ?? 0),
          ETag: `"${head.headers.get('last-modified') ?? ''}-${head.headers.get('content-length') ?? ''}"`,
        });
        await head.arrayBuffer();
      }
    }
  };
  await walk(prefix.slice(0, prefix.lastIndexOf('/') + 1));
  return out.sort((a, b) => a.Key.localeCompare(b.Key));
}

export async function serveMedia(env: IDevEnv, rel: string): Promise<Response | null> {
  if (!env.MEDIA || rel.includes('..')) return null;
  const res = await env.MEDIA.fetch(`http://media/${rel}`);
  if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const type = MEDIA_TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
  return new Response(res.body, {
    headers: {
      ...CORS, 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable',
      ...(env.DEV_ARCHIVE ? { 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' } : {}),
    },
  });
}

async function mediaObject(request: Request, rel: string, env: IDevEnv): Promise<Response> {
  if (rel.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) {
    return new Response('bad media key', { status: 400, headers: CORS });
  }
  const target = `http://media/${rel}`;
  if (request.method === 'PUT') {
    const body = await request.arrayBuffer();
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'PUT', body, headers: request.headers }));
    if (!res.ok) return new Response(`media: put failed (${res.status})`, { status: 500, headers: CORS });
    await res.arrayBuffer();
    return new Response(null, { status: 200, headers: CORS });
  }
  if (request.method === 'DELETE') {
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'DELETE' }));
    await res.arrayBuffer();
    return new Response(null, { status: res.ok || res.status === 404 ? 204 : 500, headers: CORS });
  }
  const hit = await serveMedia(env, rel);
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS });
}

function s3ListingResponse(bucket: string, prefix: string, contents: readonly { Key: string; Size: number; ETag: string }[]): Response {
  return new Response(
    JSON.stringify({ Name: bucket, Prefix: prefix, IsTruncated: false, Contents: contents }),
    { headers: { ...CORS, 'Content-Type': 'application/json' } },
  );
}

async function serveContentS3(
  request: Request,
  options: { readonly env: IDevEnv; readonly reqPath: string; readonly keyPart: string; readonly wantList: boolean; readonly prefix: string },
): Promise<Response> {
  const { env, reqPath, keyPart, wantList, prefix } = options;
  if (rawContentWrite(request, reqPath)) return new Response('Use typed content commands', { status: 403, headers: CORS });
  const contentEnv = managedContentEnv(env);
  if (wantList) {
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && prefix === PUBLISHED_PREFIX) {
      const entries = (await devPublicPublished(env)).map((bare) => {
        const Key = PUBLISHED_PREFIX + bare;
        return { Key, Size: 0, ETag: `"${Key}"` };
      });
      return s3ListingResponse('content', prefix, withSandboxPublishedS3Entries(runtimeStates.get(env), entries));
    }
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && /^(pages|prefabs)\//.test(prefix)) {
      return s3ListingResponse('content', prefix, await devManagedList(env, prefix));
    }
    const listed = await listS3ContentWithVirtualWorkbench(env, contentEnv, prefix);
    return s3ListingResponse('content', prefix, prefix === PUBLISHED_PREFIX ? withSandboxPublishedS3Entries(runtimeStates.get(env), listed) : listed);
  }
  const virtualHit = await serveSandboxContentObject(runtimeStates.get(env), contentEnv, keyPart)
    ?? await serveVirtualWorkbenchObject(request, { env, contentEnv, keyPart });
  return virtualHit ?? contentObject(request, keyPart, contentEnv);
}

async function serveCodeBucketS3(
  request: Request,
  options: { readonly env: IDevEnv; readonly bucket: string; readonly keyPart: string; readonly wantList: boolean; readonly prefix: string },
): Promise<Response> {
  const { env, bucket, keyPart, wantList, prefix } = options;
  const zone = CODE_BUCKETS[bucket];
  if (!zone) return new Response('unknown bucket', { status: 404, headers: CORS });
  if (bucket === 'public-code' && keyPart.startsWith(MEDIA_PREFIX) && !wantList) {
    if (!env.MEDIA) return new Response('media folder not configured', { status: 501, headers: CORS });
    return mediaObject(request, keyPart.slice(MEDIA_PREFIX.length), env);
  }
  if (request.method !== 'GET') return new Response('read-only bucket', { status: 405, headers: CORS });
  if (wantList) {
    const contents = await listKeys(env, `${zone}/${prefix}`);
    return s3ListingResponse(bucket, prefix, contents.map((c) => ({ ...c, Key: c.Key.slice(zone.length + 1) })));
  }
  const hit = await serveObject(env, `${zone}/${keyPart}`, { request });
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS });
}

export async function serveS3(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string },
): Promise<Response | null> {
  const { env, reqPath } = options;
  if (!env.FILES || !reqPath.startsWith(S3_PREFIX)) return null;
  const rest = reqPath.slice(S3_PREFIX.length);
  const slash = rest.indexOf('/');
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const keyPart = slash === -1 ? '' : rest.slice(slash + 1);
  const wantList = !keyPart || keyPart.endsWith('/') || url.searchParams.has('prefix');
  const prefix = url.searchParams.get('prefix') ?? keyPart;

  if (bucket === 'content') {
    return serveContentS3(request, { env, reqPath, keyPart, wantList, prefix });
  }
  return serveCodeBucketS3(request, { env, bucket, keyPart, wantList, prefix });
}

async function resolveInternalContent(
  request: Request,
  requestUrl: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string },
): Promise<Response | null> {
  const { env, reqPath } = options;
  const state = runtimeStates.get(env);
  const publicSandbox = serveSandboxPublicDoc(state, reqPath);
  if (publicSandbox) return publicSandbox;
  const contentEnv = managedContentEnv(env);
  if (reqPath.startsWith(CONTENT_PRIVATE_PREFIX)) {
    const sandboxHit = await serveSandboxContentObject(state, contentEnv, reqPath.slice(CONTENT_PRIVATE_PREFIX.length));
    if (sandboxHit) return sandboxHit;
  }
  return await handleVirtualPublicContent(request, { env, contentEnv, reqPath })
    ?? handleContent(request, requestUrl, contentEnv, reqPath);
}

async function handleLocalFetchContent(
  request: Request,
  requestUrl: URL,
  options: { readonly env: IDevEnv; readonly reqPath: string; readonly dispatch: (req: Request) => Promise<Response> },
): Promise<Response> {
  const { env, reqPath, dispatch } = options;
  if (reqPath === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE) {
    return dispatch(request);
  }
  const key = keyFor(reqPath);
  if (key && (request.method === 'GET' || request.method === 'HEAD')) {
    const hit = await serveObject(env, key, { request });
    if (hit) return hit;
  }
  const inside = await resolveInternalContent(request, requestUrl, { env, reqPath });
  if (inside) return inside;
  const isDynamic = reqPath.startsWith('/api/server-action')
    || reqPath.startsWith(CONTENT_PUBLIC_PREFIX)
    || reqPath === STATUS_PATH
    || reqPath === PING_PATH;
  return isDynamic || !key ? dispatch(request) : new Response('not found', { status: 404 });
}

function createLocalFetch(
  env: IDevEnv,
  state: IDevRuntimeState,
  extraOrigins: readonly string[] = [],
): typeof fetch {
  const real = fetch.bind(globalThis);
  const ownOrigins = new Set<string>();
  addOriginSafely(ownOrigins, env.DEFAULT_PROVIDER_ORIGIN);
  for (const candidate of extraOrigins) addOriginSafely(ownOrigins, candidate);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof input === 'string' || input instanceof Request ? toRequest(input, init) : new Request(input, init);
    if (!env.FILES || ownOrigins.size === 0) return real(request);
    const requestUrl = new URL(request.url);
    if (requestUrl.origin === env.PROVIDER?.origin) return env.PROVIDER.fetch(request);
    if (!ownOrigins.has(requestUrl.origin)) return real(request);
    const reqPath = devPathOf(requestUrl);
    if (reqPath === null) return new Response('bad request path', { status: 400 });
    if (rawContentWrite(request, reqPath)) return new Response('Use the private typed callback', { status: 403 });
    const s3 = await serveS3(request, requestUrl, { env, reqPath });
    if (s3) return s3;
    if (request.method === 'GET' && reqPath.startsWith(`/${MEDIA_PREFIX}`)) {
      const media = await serveMedia(env, reqPath.slice(MEDIA_PREFIX.length + 1));
      return media ?? new Response('not found', { status: 404 });
    }
    const dispatch = (req: Request): Promise<Response> => (state.dispatch ? state.dispatch(req) : real(req));
    return handleLocalFetchContent(request, requestUrl, { env, reqPath, dispatch });
  };
}

export function stateFor(env: IDevEnv, extraOrigins: readonly string[] = []): IDevRuntimeState {
  let state = runtimeStates.get(env);
  if (!state) {
    state = { worker: null, registry: null, localFetch: fetch.bind(globalThis) };
    state.localFetch = createLocalFetch(env, state, extraOrigins);
    runtimeStates.set(env, state);
  }
  return state;
}
