import { devStoreReadsThrough, devPreviewReadsThrough } from './devStoreReads';
export { DevStoreRead } from './devStoreReads';
import { handleDevProjectMemory, DEV_MEMORY_REVOKE_PATH } from './devProjectMemoryRoute';
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import { PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { DEV_CONTENT_PROFILE, devContentContext, handleDevContentBootstrap, handleDevContentCommands, handleDevSiteIcon, handleDevContentInfo, devContentExecution, devContentCallbackRequest, verifyDevContentPrincipal, devContentFailure, devManagedRead, devManagedList, devPublicPublished } from './devContentCommands';
import type { IDevContentEnv, IDevContentPrincipal, IDevContentCallbackProps } from './devContentCommands';
import { ProjectAccess } from '@mosetta/server-action/access';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { contentObject, devPathOf, handleContent, listContentKeys } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { IRenderEnv } from '@mosetta/server/types';
import { parseStoreConnectors, connectorsFromSingleOrigin, verifyPresigned, verifyRequest } from '@mosetta/stores';
import { grantThrough, useCapabilityFetch } from '@mosetta/server/storeCapability';
import { devSecretsThrough } from './devSecrets';
import { databaseThrough } from '@mosetta/server/database';

/** the one project a dev host serves — its database's name in `.mosetta/database/` */
const DEV_PROJECT = 'dev';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IStoreConnector } from '@mosetta/stores';
import { MEDIA_PREFIX } from '@mosetta/content/media';
import { echoTranslator, handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import { PREVIEW_OPEN_PATH, previewOpenTarget } from '@mosetta/content/preview';
import { handleMediaUpload, MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH } from '@mosetta/server/mediaUpload';

/**
 * Workerd DEV entry: rendering AND static serving on ONE port.
 *
 * Why one port: the dev environment is exposed via a tunnel (cloudflared/ngrok) so code on the
 * developer's machine connects to the prod app as a regular provider. A tunnel carries one address.
 *
 * Artifacts live ON DISK and are served by workerd's `disk` service (the `FILES` binding). There
 * is no in-memory storage (Durable Object) or upload protocol anymore: node just writes files —
 * it owns the disk anyway.
 *
 * Directory layout:
 *
 *   <dir>/current/…    ← artifacts currently being served
 *   <dir>/next/…       ← the next build while it is being written
 *   <dir>/lock         ← exists while a rebuild is in progress
 *   <dir>/dev.json     ← build/typecheck status (read by the error overlay)
 *
 * WRITES ARE ALL-OR-NOTHING: node builds `next` in full and swaps directories with two `rename`s.
 * A reader can therefore never see a half-built tree, and a failed build simply leaves the
 * previous one in place. (Swapping a symlink does not work: the `disk` service resolves its path
 * once at startup — verified by a spike; but it reads directory CONTENTS per request, so swapping
 * INSIDE works.)
 *
 * LOCK: while the `lock` file exists, the worker answers NOTHING (static, render, server actions)
 * and polls the file itself. Node sends nothing — it only creates and removes the file, and
 * removal is guaranteed (`finally`). The timeout is a safety valve for a truly hung build.
 *
 * The PROD entry (`worker.ts`) knows nothing about any of this.
 */

const S3_PREFIX = '/__mosetta_s3__/';
const CONTENT_PUBLIC_PREFIX = '/__mosetta__/';
// base of the content-PRIVATE zone: home of the router artifact and content-public source maps
const CONTENT_PRIVATE_PREFIX = '/__mosetta__/content/';
const RELOAD_PATH = '/__mosetta__/reload';
// dev build status for the error overlay
const STATUS_PATH = '/__mosetta_dev__/status.json';
// self-description descriptor: which providers this dev is ready to serve
const PROVIDERS_PATH = '/__mosetta__/providers';
const PRIVATE_PREFIX = '/private/';
// an S3 bucket = a STORE; code buckets map onto zones of the artifact tree
const CODE_BUCKETS: Record<string, string> = { 'public-code': 'public', 'private-code': 'private' };
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 40;
const RELOAD_POLL_MS = 200;

const CTYPES: Record<string, string> = {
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
// the `disk` service serves everything as application/octet-stream — restore the type by extension
const ctypeOf = (key: string) => CTYPES[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };

/** who calls on dev: the developer at the machine, an editor of the project (as the platform says it) */
const DEV_CALLER = JSON.stringify({ id: 'developer', via: 'dev', login: 'developer', may: [{ projectId: 'dev', permission: '*', scopeId: 'common' }] });

interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

interface IDevEnv extends IRenderEnv, IContentEnv, IDevContentEnv {
  /** disk service: directory of artifact generations (plus the pointer, lock, and reload counter) */
  readonly FILES?: IFetcher;
  /** explicit provider registry with credentials: runner registry + dev-S3 key table */
  readonly PROVIDERS?: string;
  /** disk service: uploaded pictures (the dev stand-in for the CDN's media folder), writable */
  readonly MEDIA?: IFetcher;
}

// --- closed-by-default dev -----------------------------------------------------------------

interface IDevKey { readonly secret: string; readonly write: boolean }

// the registry and key table are parsed once: env is immutable for the process lifetime
let parsedRegistry: { raw: string; providers: IStoreConnector[]; keys: Map<string, IDevKey> } | null = null;

function registryOf(env: IDevEnv): { providers: IStoreConnector[]; keys: Map<string, IDevKey> } {
  const raw = env.PROVIDERS ?? '';
  if (parsedRegistry?.raw === raw) return parsedRegistry;
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch { /* malformed env — treat as no registry */ }
  const providers = parseStoreConnectors(value);
  // only self entries count as keys to MY store: an endpoint whose path is our own S3 entry
  // (the path survives tunneling, unlike the origin) — foreign credentials from mixed lists
  // (prod content) must not open my storage
  const keys = new Map<string, IDevKey>();
  for (const p of providers) {
    const { connector } = p;
    if (connector.transport !== 's3' || !connector.credentials) continue;
    try {
      if (new URL(connector.endpoint).pathname !== S3_PREFIX) continue;
    } catch {
      continue;
    }
    keys.set(connector.credentials.accessKeyId, {
      secret: connector.credentials.secretAccessKey,
      write: p.intent === 'read-write',
    });
  }
  parsedRegistry = { raw, providers, keys };
  return parsedRegistry;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopback = (url: URL) => LOOPBACK_HOSTS.has(url.hostname);
const isWriteMethod = (method: string) => method === 'PUT' || method === 'DELETE' || method === 'POST';

/**
 * Which key this path requires; `null` — the surface is open. What is closed is the STORE, not
 * the path: both URL forms of private (S3 entry and legacy) require a signature. What stays open
 * is what a CDN would see: the public zone, published listing/documents, the descriptor, SSE.
 *
 * Two loopback exceptions: source maps (DevTools cannot sign) and build status (the in-browser
 * overlay). Through an HTTP tunnel the Host is public — both are closed there; a raw TCP tunnel
 * does not rewrite Host — that is the documented boundary of the exception.
 */
function requiredAccess(request: Request, url: URL, path: string): 'read' | 'write' | null {
  const p = path;
  if (p.startsWith(S3_PREFIX)) {
    const bucket = p.slice(S3_PREFIX.length).split('/')[0];
    // public-code reads are what a CDN serves — open; a WRITE there (an upload) needs the write key
    if (bucket !== 'content' && bucket !== 'private-code') return isWriteMethod(request.method) ? 'write' : null;
    return isWriteMethod(request.method) ? 'write' : 'read';
  }
  if (p.startsWith(PRIVATE_PREFIX)) {
    if (p.endsWith('.map') && isLoopback(url)) return null;
    return 'read';
  }
  if (p.startsWith(CONTENT_PRIVATE_PREFIX)) return isWriteMethod(request.method) ? 'write' : 'read';
  if (p === STATUS_PATH) return isLoopback(url) ? null : 'read';
  return null;
}

/** `null` — allowed through; Response — refusal. An empty key table = an open library build
 *  (closedness is guaranteed by the CLI, which ALWAYS seeds keys) */
async function authorize(request: Request, url: URL, env: IDevEnv, path: string): Promise<Response | null> {
  const access = requiredAccess(request, url, path);
  if (!access) return null;
  const { keys } = registryOf(env);
  if (keys.size === 0) return null;
  const lookup = (id: string) => keys.get(id)?.secret ?? null;
  // an address the host presigned (a media upload from the browser) carries its signature in the query
  const verified = url.searchParams.has('X-Amz-Signature') ? await verifyPresigned(request, lookup) : await verifyRequest(request, lookup);
  const key = verified ? keys.get(verified.accessKeyId) : null;
  if (!key || (access === 'write' && !key.write)) {
    return new Response('signature required (dev is closed by default)', { status: 403, headers: CORS });
  }
  return null;
}

function rawContentWrite(request: Request, path: string): boolean {
  return isWriteMethod(request.method) && (path.startsWith(CONTENT_PRIVATE_PREFIX) || path === S3_PREFIX + 'content' || path.startsWith(S3_PREFIX + 'content/'));
}
async function verifiedDevWrite(request: Request, url: URL, env: IDevEnv): Promise<boolean> {
  const { keys } = registryOf(env);
  if (!keys.size) return false;
  const lookup = (id: string) => keys.get(id)?.secret ?? null;
  const verified = url.searchParams.has('X-Amz-Signature') ? await verifyPresigned(request, lookup) : await verifyRequest(request, lookup);
  return !!verified && keys.get(verified.accessKeyId)?.write === true;
}
function managedContentEnv(env: IDevEnv): IContentEnv {
  return env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE ? { ...env, managedRead: (request, key) => devManagedRead(request, env, key).catch(devContentFailure) } : env;
}

// Decoded '%' is filename data: a second URL consumer must not reinterpret encoded traversal.
const diskGet = (env: IDevEnv, filePath: string) => env.FILES!.fetch(`http://files/${filePath.split('/').map(encodeURIComponent).join('/')}`);
// artifacts live in `current/`, which node replaces wholesale with two `rename`s:
// all-or-nothing, so a reader can never see a half-built tree
const CURRENT = 'current';

/**
 * Wait for the lock to be released by POLLING the file: the `disk` service has no events, but
 * node needs no back-channel either — it only creates and removes the file.
 */
async function waitUnlocked(env: IDevEnv): Promise<void> {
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
function keyFor(pathname: string): string | null {
  if (pathname.startsWith(PRIVATE_PREFIX)) return `private/${pathname.slice(PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PRIVATE_PREFIX)) return `content-private/${pathname.slice(CONTENT_PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PUBLIC_PREFIX)) return `content-public/${pathname.slice(CONTENT_PUBLIC_PREFIX.length)}`;
  if (pathname.startsWith('/')) return `public/${pathname.slice(1)}`;
  return null;
}

async function serveObject(
  env: IDevEnv,
  key: string,
  request: Request,
  extraHeaders: Record<string, string> = {},
): Promise<Response | null> {
  const res = await diskGet(env, `${CURRENT}/${key}`);
  if (!res.ok) return null;
  // for a DIRECTORY, `disk` answers 200 with a JSON listing — that is a miss for us (otherwise
  // `/` would masquerade as an artifact and rendering would never start). Files it always serves
  // as octet-stream.
  if ((res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  // synthesize the ETag ourselves: `disk` only provides last-modified. Unchanged files move
  // between generations as hard links, so their mtime stays put — the key is stable.
  const etag = `"${res.headers.get('last-modified') ?? ''}-${res.headers.get('content-length') ?? ''}"`;
  const headers: Record<string, string> = {
    ...CORS, ...extraHeaders, 'Content-Type': ctypeOf(key), ETag: etag,
  };
  if (request.headers.get('if-none-match') === etag) {
    await res.arrayBuffer();
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { headers });
}

/** recursive walk: `disk` returns per-directory JSON listings, prefixes are assembled by us */
async function listKeys(env: IDevEnv, prefix: string): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const out: { Key: string; Size: number; ETag: string }[] = [];
  const walk = async (rel: string) => {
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

const MEDIA_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm' };

/** the public URL form of an upload: /media/<rel> — what an Image block's src points at in dev */
async function serveMedia(env: IDevEnv, rel: string): Promise<Response | null> {
  if (!env.MEDIA || rel.includes('..')) return null;
  const res = await env.MEDIA.fetch(`http://media/${rel}`);
  if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const type = MEDIA_TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
  return new Response(res.body, { headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
}

/** one uploaded picture: PUT stores it, DELETE removes it, GET serves it (the S3 form) */
async function mediaObject(request: Request, rel: string, env: IDevEnv): Promise<Response> {
  if (rel.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) return new Response('bad media key', { status: 400, headers: CORS });
  const target = `http://media/${rel}`;
  if (request.method === 'PUT') {
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'PUT', body: request.body, headers: request.headers }));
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

/**
 * S3-like entry (in prod this is the storage API, not the CDN — hence a separate entry in dev
 * too). A bucket = a store: code buckets read the disk's artifact zones, the `content` bucket is
 * a writable source, going through the SAME policy code as the legacy content channel. `null` —
 * not our path. Extracted as a function because TWO callers need it: the external fetch and the
 * runner's `localFetch` (our own origin is served without a socket, and the runner now addresses
 * content in the S3 form).
 */
async function serveS3(request: Request, url: URL, env: IDevEnv, path: string): Promise<Response | null> {
  if (!env.FILES || !path.startsWith(S3_PREFIX)) return null;
  const rest = path.slice(S3_PREFIX.length);
  const slash = rest.indexOf('/');
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const keyPart = slash === -1 ? '' : rest.slice(slash + 1);
  const wantList = !keyPart || keyPart.endsWith('/') || url.searchParams.has('prefix');
  const prefix = url.searchParams.get('prefix') ?? keyPart;
  const listing = (contents: { Key: string; Size: number; ETag: string }[]) => new Response(
    JSON.stringify({ Name: bucket, Prefix: prefix, IsTruncated: false, Contents: contents }),
    { headers: { ...CORS, 'Content-Type': 'application/json' } },
  );

  if (bucket === 'content') {
    if (rawContentWrite(request, path)) return new Response('Use typed content commands', { status: 403, headers: CORS });
    if (wantList) {
      if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && prefix === PUBLISHED_PREFIX) {
        return listing((await devPublicPublished(env)).map((bare) => {
          const Key = PUBLISHED_PREFIX + bare; return { Key, Size: 0, ETag: `"${Key}"` };
        }));
      }
      return listing(env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && /^(pages|prefabs)\//.test(prefix)
        ? await devManagedList(env, prefix) : await listContentKeys(env, prefix));
    }
    return contentObject(request, keyPart, managedContentEnv(env));
  }
  const zone = CODE_BUCKETS[bucket];
  if (!zone) return new Response('unknown bucket', { status: 404, headers: CORS });
  // the media folder of the public store is the one WRITABLE corner of the code buckets: the
  // editor's uploads land here (prod: the CDN bucket), the artifact zones stay read-only
  if (bucket === 'public-code' && keyPart.startsWith(MEDIA_PREFIX) && !wantList) {
    if (!env.MEDIA) return new Response('media folder not configured', { status: 501, headers: CORS });
    return mediaObject(request, keyPart.slice(MEDIA_PREFIX.length), env);
  }
  if (request.method !== 'GET') return new Response('read-only bucket', { status: 405, headers: CORS });
  if (wantList) {
    const contents = await listKeys(env, `${zone}/${prefix}`);
    return listing(contents.map((c) => ({ ...c, Key: c.Key.slice(zone.length + 1) })));
  }
  const hit = await serveObject(env, `${zone}/${keyPart}`, request);
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS });
}

async function reloadStamp(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'reload');
  if (!res.ok) return '';
  return (await res.text()).trim();
}

/** the status as ONE line: a raw newline would end the SSE frame in the middle of the payload */
async function statusLine(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'dev.json');
  if (!res.ok) return '{"ok":true}';
  try {
    return JSON.stringify(JSON.parse(await res.text()));
  } catch {
    return '{"ok":true}';
  }
}

/**
 * SSE reload: the worker holds the connections itself and watches a counter that node bumps ONLY
 * on code edits (content edits are written by the editor — a reload would kill its session).
 * Polls the file, like the lock: no back-channel from node is needed at all.
 *
 * The same stream carries the build STATUS (`event: status`) — the page has this connection open
 * anyway, and the browser has no business polling `status.json` beside it: a poll costs one more
 * socket out of the origin's handful, and the answer arrives a whole second late. The status goes
 * out on connect and then only when it changes.
 */
function sseReload(env: IDevEnv): Response {
  const encoder = new TextEncoder();
  let stopped = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('retry: 1000\n\n'));
      const pump = async () => {
        let last = await reloadStamp(env);
        let status = '';
        while (!stopped) {
          const nowStatus = await statusLine(env);
          const now = await reloadStamp(env);
          const frames = (nowStatus === status ? '' : `event: status\ndata: ${nowStatus}\n\n`)
            + (now === last ? '' : 'data: reload\n\n');
          status = nowStatus;
          last = now;
          if (frames) {
            try {
              controller.enqueue(encoder.encode(frames));
            } catch {
              return; // client is gone
            }
          }
          await new Promise((resolve) => setTimeout(resolve, RELOAD_POLL_MS));
        }
      };
      void pump();
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}

let worker: FactoryGate | null = null;
// env of the CURRENT request: the runner outlives requests, but the fetcher bindings do not
let activeEnv: IDevEnv | null = null;

/**
 * Fetch for the runner that avoids our own socket: our origin is served straight from disk.
 * Going over loopback for every artifact is an extra hop plus socket-level errors
 * (`connect(): Can't assign requested address`) that we have actually hit.
 */
function localFetch(): typeof fetch {
  const real = fetch.bind(globalThis);
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const env = activeEnv;
    if (!env?.FILES) return real(request);
    const own = env.DEFAULT_PROVIDER_ORIGIN ?? '';
    if (!own || !request.url.startsWith(own)) return real(request);
    const requestUrl = new URL(request.url);
    const path = devPathOf(requestUrl);
    if (path === null) return new Response('bad request path', { status: 400 });
    if (rawContentWrite(request, path)) return new Response('Use the private typed callback', { status: 403 });
    // S3 form BEFORE keyFor: otherwise `/__mosetta_s3__/…` would match the public zone
    const s3 = await serveS3(request, requestUrl, env, path);
    if (s3) return s3;
    const key = keyFor(path);
    if (key) {
      const hit = await serveObject(env, key, request);
      if (hit) return hit;
    }
    // not an artifact but a content surface (the app's config.json, revisions) — serve it RIGHT
    // HERE from our own bindings: no socket comes into play at all
    const inside = await handleContent(request, requestUrl, env, path);
    if (inside) return inside;
    console.warn(`[mosetta dev] self-fetch not served locally: ${request.url}`);
    return real(request);
  };
}

// the store capability every isolate reaches its stores through — offered via ctx.exports
export { StoreCapability } from './storeCapability';
// the project's dev secrets (`.mosetta/secrets.json`) a server module asks for — the stub behind its `SECRETS`
export { DevSecrets } from './devSecrets';
// the project's database (`.mosetta/database/`, a SQLite-backed Durable Object) — the stub behind an action's `DATABASE`
export { DatabaseCapability, ProjectDatabase } from './database';
export { DevProjectDatabase } from './devProjectDatabase';
// …and it reaches our own origin the way the runner does: from disk, no loopback socket
useCapabilityFetch(localFetch());

export async function serveDev(request: Request, env: IDevEnv, ctx?: IHostContext, privatePrincipal?: IDevContentPrincipal): Promise<Response> {
  const url = new URL(request.url);
  const path = devPathOf(url);
  if (path === null) return new Response('bad request path', { status: 400, headers: CORS });
  activeEnv = env;

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  // closed-by-default dev: the signature is checked BEFORE any dispatching;
  // the runner's internal reads go through localFetch and never get here
  const bootstrap = await handleDevContentBootstrap(request, env, path);
  if (bootstrap) return bootstrap;
  const protectedCall = [PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH, '/__mosetta__/site/icon'].includes(path) || path.startsWith('/api/server-action') || path === '/__mosetta__/content/commands' || path === '/__mosetta__/project';
  const previewNavigation = request.method === 'GET' && (path === PREVIEW_OPEN_PATH || url.searchParams.has('previewToken'));
  const principal = privatePrincipal ?? (protectedCall ? await devContentContext(request, env, await verifiedDevWrite(request, url, env))
    : previewNavigation ? await devContentContext(request, env, false) : null);
  const memory = await handleDevProjectMemory(request, env, principal, path);
  if (memory) return memory;
  const icon = await handleDevSiteIcon(request, env, principal, path);
  if (icon) return icon;
  const command = await handleDevContentCommands(request, env, principal, path);
  if (command) return command;
  const information = handleDevContentInfo(request, env, principal, path);
  if (information) return information;
  if (rawContentWrite(request, path)) return new Response('Use typed content commands', { status: 403, headers: CORS });
  const denied = await authorize(request, url, env, path);
  if (denied) return denied;

  if (env.FILES) {
    // SSE is held by us: the connection is long-lived, the lock does not apply to it
    if (path === RELOAD_PATH) return sseReload(env);
    // build status for the error overlay ANSWERS DURING A REBUILD TOO — reporting "a build is
    // in progress / broken" is its whole purpose, and a status request parked on the lock
    // stacks up with every page's poller until the browser's connection budget runs dry
    if (path === STATUS_PATH) {
      const res = await diskGet(env, 'dev.json');
      return new Response(res.ok ? res.body : '{"ok":true}', {
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    // a rebuild is in progress — every OTHER request waits for it to finish
    await waitUnlocked(env);
    // self-description: a provider list derived from the REQUEST origin — works through a
    // tunnel too. Replaced `/__mosetta__/capabilities`: writable is no longer a flag but the
    // content provider's `put` operation.
    if (path === PROVIDERS_PATH) {
      return new Response(JSON.stringify(connectorsFromSingleOrigin(url.origin)), {
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
  }

  const s3 = await serveS3(request, url, env, path);
  if (s3) return s3;

  // the translator dev offers: an echo that marks the language — the flow is exercised, no
  // model is called (the platform's Worker answers the same path with a real one)
  if (path === TRANSLATE_PATH) {
    const answered = await handleTranslate(request, echoTranslator);
    return new Response(answered.body, { status: answered.status, headers: { ...CORS, ...Object.fromEntries(answered.headers) } });
  }

  // The selector names a draft; only the persistent server-issued local session opens it.
  if (path === PREVIEW_OPEN_PATH) {
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && !principal) return new Response('Local session required', { status: 403 });
    const target = previewOpenTarget(url);
    return target ? Response.redirect(target.toString(), 302) : new Response('preview: previewToken and path, please', { status: 400 });
  }

  // Scoped media requires an original-credential-bound Root port. Dev has none by default.
  if (url.pathname === MEDIA_UPLOAD_PATH || url.pathname === MEDIA_COMPLETE_PATH) {
    const answered = await handleMediaUpload(request, null);
    return new Response(answered.body, { status: answered.status, headers: { ...CORS, ...Object.fromEntries(answered.headers) } });
  }

  // uploaded pictures: the public URL form of the media folder
  if (request.method === 'GET' && path.startsWith(`/${MEDIA_PREFIX}`)) {
    const media = await serveMedia(env, path.slice(MEDIA_PREFIX.length + 1));
    if (media) return media;
  }

  // static in "CDN form": the public zone from the root, private and content zones under their
  // own prefixes (the same URLs the standalone node provider served — nothing below changes)
  const key = env.FILES ? keyFor(path) : null;
  if (env.FILES && key && request.method === 'GET') {
    // source-map pairing: a public js file's map lives in its private twin
    const extra: Record<string, string> = {};
    if (key.startsWith('public/') && key.endsWith('.js')) {
      const rel = key.slice('public/'.length);
      const map = await diskGet(env, `${CURRENT}/private/${rel}.map`);
      if (map.ok) extra.SourceMap = `/private/${rel.split('/').map(encodeURIComponent).join('/')}.map`;
      await map.arrayBuffer();
    }
    const hit = await serveObject(env, key, request, extra);
    if (hit) return hit;
  }

  // content channel: reading/writing revisions, listing published documents, config.json as a
  // regular storage object. The worker itself owns the source folders (writable disk bindings).
  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && path === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && request.method === 'GET') {
    const body = JSON.stringify(await devPublicPublished(env));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const etag = '"' + [...digest].map((one) => one.toString(16).padStart(2, '0')).join('') + '"';
    const headers = { ...CORS, ETag: etag, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
    return new Response(request.headers.get('if-none-match') === etag ? null : body, { status: request.headers.get('if-none-match') === etag ? 304 : 200, headers });
  }
  const content = await handleContent(request, url, managedContentEnv(env), path);
  if (content) return content;

  // everything else is rendering (page routes, server actions). Dev is the trust boundary here,
  // and the one at the machine is the site's developer: vouched for in the platform's words, as
  // an editor of the project — an incoming identity is replaced, never believed; as an editor,
  // their server actions read the blocks of drafts too
  {
    const headers = new Headers(request.headers);
    headers.delete(IDENTITY_HEADER); headers.delete(DRAFT_ACCESS_HEADER);
    if (principal) {
      headers.delete('authorization'); headers.delete('x-amz-security-token');
    }
    if (principal) {
      headers.set(IDENTITY_HEADER, DEV_CALLER); headers.set(DRAFT_ACCESS_HEADER, '1');
    }
    // the hosts' words about services: no browser says them
    headers.delete(SERVICE_CALL_HEADER);
    headers.delete(BLOCK_GIVEN_HEADER);
    const safeUrl = new URL(request.url);
    if (principal) for (const name of [...safeUrl.searchParams.keys()]) if (name.toLowerCase().startsWith('x-amz-')) safeUrl.searchParams.delete(name);
    request = ProjectAccess.withContext(new Request(safeUrl, new Request(request, { headers })), { projectId: 'dev', scopeIds: principal ? ['common'] : [] });
  }
  if (!worker) {
    worker = env.FILES
      ? new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', localFetch(), registryOf(env).providers)
      : FactoryGate.fromEnv(env);
  }
  return worker.fetch(request, env, grantThrough(ctx, devStoreReadsThrough(ctx, principal), await devPreviewReadsThrough(request, env, ctx, principal)), undefined, devSecretsThrough(ctx), undefined, undefined, databaseThrough(ctx, DEV_PROJECT), devContentExecution(principal, env, ctx, url.origin));
}

export default { fetch: (request: Request, env: IDevEnv, ctx?: IHostContext) => serveDev(request, env, ctx).catch(devContentFailure) };
export { DevContentProject } from './devContentCommands';
/** A fresh, private invocation callback. No identity header, cookie or globalOutbound confers it. */
export class DevCallerOutbound extends WorkerEntrypoint<IDevEnv, IDevContentCallbackProps> {
  async fetch(request: Request): Promise<Response> {
    try {
      const forwarded = devContentCallbackRequest(request, this.ctx.props);
      if (!await verifyDevContentPrincipal(this.env, this.ctx.props.principal)) return new Response('Local principal expired', { status: 403 });
      return serveDev(forwarded, this.env, this.ctx as unknown as IHostContext, this.ctx.props.principal);
    } catch (error) {
      return devContentFailure(error);
    }
  }
}
