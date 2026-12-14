// S3 signature verification, access-control rules, and managed content env wrapper for devServer.
import type { IContentEnv } from '@mosetta/server/devContent';
import { parseStoreConnectors, verifyPresigned, verifyRequest } from '@mosetta/stores';
import { DEV_CONTENT_PROFILE, devContentFailure, devManagedRead } from './devContent';
import {
  CONTENT_PRIVATE_PREFIX,
  CORS,
  isLoopback,
  isWriteMethod,
  PRIVATE_PREFIX,
  S3_PREFIX,
  STATUS_PATH,
} from './devServerTypes';
import type { IDevEnv, IDevKey, IDevRuntimeState, IParsedRegistry } from './devServerTypes';

function parseRegistry(raw: string): IParsedRegistry {
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    // fallback: malformed PROVIDERS env is treated as empty registry.
  }
  const providers = parseStoreConnectors(value);
  const keys = new Map<string, IDevKey>();
  for (const p of providers) {
    const { connector } = p;
    if (connector.transport !== 's3' || !connector.credentials) continue;
    try {
      if (new URL(connector.endpoint).pathname !== S3_PREFIX) continue;
    } catch {
      // safe: ignore connector entries with invalid endpoint URLs.
      continue;
    }
    keys.set(connector.credentials.accessKeyId, {
      secret: connector.credentials.secretAccessKey,
      write: p.intent === 'read-write',
    });
  }
  return { raw, providers, keys };
}

export function registryOf(env: IDevEnv, state: IDevRuntimeState): IParsedRegistry {
  const raw = env.PROVIDERS ?? '';
  if (state.registry?.raw === raw) return state.registry;
  state.registry = parseRegistry(raw);
  return state.registry;
}

function requiredAccess(request: Request, url: URL, reqPath: string): 'read' | 'write' | null {
  if (reqPath.startsWith(S3_PREFIX)) {
    const bucket = reqPath.slice(S3_PREFIX.length).split('/')[0];
    if (bucket !== 'content' && bucket !== 'private-code') return isWriteMethod(request.method) ? 'write' : null;
    return isWriteMethod(request.method) ? 'write' : 'read';
  }
  if (reqPath.startsWith(PRIVATE_PREFIX)) {
    return reqPath.endsWith('.map') && isLoopback(url) && !process.env.SOURCE_MAP_TOKEN ? null : 'read';
  }
  if (reqPath.startsWith(CONTENT_PRIVATE_PREFIX)) return isWriteMethod(request.method) ? 'write' : 'read';
  if (reqPath === STATUS_PATH) return isLoopback(url) ? null : 'read';
  return null;
}

async function verifyS3Key(
  request: Request,
  url: URL,
  keys: ReadonlyMap<string, IDevKey>,
): Promise<IDevKey | null> {
  const lookup = (id: string): string | null => keys.get(id)?.secret ?? null;
  const verified = url.searchParams.has('X-Amz-Signature')
    ? await verifyPresigned(request, lookup)
    : await verifyRequest(request, lookup);
  return verified ? (keys.get(verified.accessKeyId) ?? null) : null;
}

export async function authorizeDevRequest(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState; readonly reqPath: string },
): Promise<Response | null> {
  const access = requiredAccess(request, url, options.reqPath);
  if (!access) return null;
  const { keys } = registryOf(options.env, options.state);
  if (keys.size === 0) {
    // When the map service is enabled, private static and S3 aliases cannot bypass its token.
    if (process.env.SOURCE_MAP_TOKEN && options.reqPath.endsWith('.map')) return new Response(null, { status: 403 });
    return null;
  }
  const key = await verifyS3Key(request, url, keys);
  if (!key || (access === 'write' && !key.write)) {
    return new Response('signature required (dev is closed by default)', { status: 403, headers: CORS });
  }
  return null;
}

export function rawContentWrite(request: Request, reqPath: string): boolean {
  return isWriteMethod(request.method)
    && (reqPath.startsWith(CONTENT_PRIVATE_PREFIX) || reqPath === `${S3_PREFIX}content` || reqPath.startsWith(`${S3_PREFIX}content/`));
}

export async function verifiedDevWrite(
  request: Request,
  url: URL,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState },
): Promise<boolean> {
  const { keys } = registryOf(options.env, options.state);
  if (!keys.size) return false;
  const key = await verifyS3Key(request, url, keys);
  return key?.write === true;
}

export function managedContentEnv(env: IDevEnv): IContentEnv {
  return env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE
    ? { ...env, managedRead: (request, key) => devManagedRead(request, env, key).catch(devContentFailure) }
    : env;
}
