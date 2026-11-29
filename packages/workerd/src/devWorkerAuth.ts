import type { IContentEnv } from '@mosetta/server/devContent';
import type { IRenderEnv } from '@mosetta/server/types';
import { parseStoreConnectors, verifyPresigned, verifyRequest } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { devManagedRead } from './devContentRoutes';
import { DEV_CONTENT_PROFILE } from './devContentTypes';
import type { IDevContentEnv } from './devContentTypes';
import { devContentFailure } from './errors';

export const S3_PREFIX = '/__mosetta_s3__/';
export const CONTENT_PUBLIC_PREFIX = '/__mosetta__/';
// base of the content-PRIVATE zone: home of the router artifact and content-public source maps
export const CONTENT_PRIVATE_PREFIX = '/__mosetta__/content/';
export const RELOAD_PATH = '/__mosetta__/reload';
// dev build status for the error overlay
export const STATUS_PATH = '/__mosetta_dev__/status.json';
// self-description descriptor: which providers this dev is ready to serve
export const PROVIDERS_PATH = '/__mosetta__/providers';
export const PRIVATE_PREFIX = '/private/';

export const CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface IDevFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IDevEnv extends IRenderEnv, IContentEnv, IDevContentEnv {
  /** disk service: directory of artifact generations (plus the pointer, lock, and reload counter) */
  readonly FILES?: IDevFetcher;
  /** explicit provider registry with credentials: runner registry + dev-S3 key table */
  readonly PROVIDERS?: string;
  /** disk service: uploaded pictures (the dev stand-in for the CDN's media folder), writable */
  readonly MEDIA?: IDevFetcher;
}

export interface IDevKey {
  readonly secret: string;
  readonly write: boolean;
}

export interface IDevRegistry {
  readonly providers: IStoreConnector[];
  readonly keys: Map<string, IDevKey>;
}

// the registry and key table are parsed once: env is immutable for the process lifetime
let parsedRegistry: { readonly raw: string; readonly providers: IStoreConnector[]; readonly keys: Map<string, IDevKey> } | null = null;

export function registryOf(env: IDevEnv): IDevRegistry {
  const raw = env.PROVIDERS ?? '';
  if (parsedRegistry?.raw === raw) return parsedRegistry;
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    // fallback: malformed PROVIDERS env is treated as an empty registry
  }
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
      // safe: ignore provider entries with non-URL endpoints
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

const isLoopback = (url: URL): boolean => LOOPBACK_HOSTS.has(url.hostname);

export const isWriteMethod = (method: string): boolean => method === 'PUT' || method === 'DELETE' || method === 'POST';

/**
 * Which key this path requires; `null` — the surface is open. What is closed is the STORE, not
 * the path: both URL forms of private (S3 entry and legacy) require a signature. What stays open
 * is what a CDN would see: the public zone, published listing/documents, the descriptor, SSE.
 *
 * Two loopback exceptions: source maps (DevTools cannot sign) and build status (the in-browser
 * overlay). Through an HTTP tunnel the Host is public — both are closed there; a raw TCP tunnel
 * does not rewrite Host — that is the documented boundary of the exception.
 */
export function requiredAccess(request: Request, url: URL, path: string): 'read' | 'write' | null {
  if (path.startsWith(S3_PREFIX)) {
    const bucket = path.slice(S3_PREFIX.length).split('/')[0];
    // public-code reads are what a CDN serves — open; a WRITE there (an upload) needs the write key
    if (bucket !== 'content' && bucket !== 'private-code') return isWriteMethod(request.method) ? 'write' : null;
    return isWriteMethod(request.method) ? 'write' : 'read';
  }
  if (path.startsWith(PRIVATE_PREFIX)) {
    return path.endsWith('.map') && isLoopback(url) ? null : 'read';
  }
  if (path.startsWith(CONTENT_PRIVATE_PREFIX)) return isWriteMethod(request.method) ? 'write' : 'read';
  if (path === STATUS_PATH) return isLoopback(url) ? null : 'read';
  return null;
}

/** Verifies either a presigned query signature or SigV4 Authorization header against `keys`. */
export async function verifyDevSignature(
  request: Request,
  url: URL,
  keys: ReadonlyMap<string, IDevKey>,
): Promise<IDevKey | null> {
  const lookup = (id: string): string | null => keys.get(id)?.secret ?? null;
  // an address the host presigned (a media upload from the browser) carries its signature in the query
  const verified = url.searchParams.has('X-Amz-Signature')
    ? await verifyPresigned(request, lookup)
    : await verifyRequest(request, lookup);
  return verified ? keys.get(verified.accessKeyId) ?? null : null;
}

/**
 * `null` — allowed through; Response — refusal. An empty key table = an open library build
 * (closedness is guaranteed by the CLI, which ALWAYS seeds keys).
 */
export async function authorize(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly path: string;
}): Promise<Response | null> {
  const access = requiredAccess(options.request, options.url, options.path);
  if (!access) return null;
  const { keys } = registryOf(options.env);
  if (keys.size === 0) return null;
  const key = await verifyDevSignature(options.request, options.url, keys);
  if (!key || (access === 'write' && !key.write)) {
    return new Response('signature required (dev is closed by default)', { status: 403, headers: CORS_HEADERS });
  }
  return null;
}

export function rawContentWrite(request: Request, path: string): boolean {
  return isWriteMethod(request.method)
    && (path.startsWith(CONTENT_PRIVATE_PREFIX) || path === `${S3_PREFIX}content` || path.startsWith(`${S3_PREFIX}content/`));
}

export async function verifiedDevWrite(request: Request, url: URL, env: IDevEnv): Promise<boolean> {
  const { keys } = registryOf(env);
  if (!keys.size) return false;
  const key = await verifyDevSignature(request, url, keys);
  return key?.write === true;
}

export function managedContentEnv(env: IDevEnv): IContentEnv {
  return env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE
    ? { ...env, managedRead: (request, key) => devManagedRead(request, env, key).catch(devContentFailure) }
    : env;
}

export function withCorsHeaders(response: Response): Response {
  return new Response(response.body, {
    status: response.status,
    headers: { ...CORS_HEADERS, ...Object.fromEntries(response.headers) },
  });
}
