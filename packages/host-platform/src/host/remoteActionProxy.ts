// Anonymous proxy for public `remote: true` ServerActions without an OAuth installation.
// Strips all cookies, site credentials, and internal host headers before forwarding to the publisher origin.
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IHostConfig } from './hostConfigTypes';

const MAX_REMOTE_BODY_BYTES = 256 * 1024;
const REMOTE_TIMEOUT_MS = 15_000;
const SAFE_REQUEST_HEADERS = ['content-type', 'accept', 'accept-language'] as const;
const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
]);

function jsonFailure(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}

function parseHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    // fallback: malformed URL cannot be used as remote action origin
    return null;
  }
}

function resolveRemoteOrigin(request: Request, target: IExecutionTarget, config: IHostConfig): { readonly origin?: string; readonly error?: Response } {
  const candidate = config.remoteActionOrigin?.(target) ?? target.sourceUrl ?? null;
  const origin = parseHttpOrigin(candidate);
  if (!origin) {
    return { error: jsonFailure(502, 'REMOTE_ACTION_ORIGIN_UNAVAILABLE', 'Remote action publisher origin is unavailable') };
  }
  const siteOrigin = parseHttpOrigin(config.publicOrigin);
  const requestOrigin = parseHttpOrigin(request.url);
  if (origin === siteOrigin || origin === requestOrigin) {
    return { error: jsonFailure(403, 'REMOTE_ACTION_ORIGIN_FORBIDDEN', 'Remote action cannot target the local site origin') };
  }
  return { origin };
}

function sanitizeUpstreamResponse(upstream: Response): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || lower.startsWith('x-mosetta-')) return;
    headers.append(key, value);
  });
  headers.set('cache-control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers });
}

/** Proxies a public `remote: true` action anonymously to its publisher host without site cookies or tokens. */
export async function proxyAnonymousRemoteAction(options: {
  readonly request: Request;
  readonly target: IExecutionTarget;
  readonly config: IHostConfig;
}): Promise<Response> {
  const { request, target, config } = options;
  if (!target.actionName) {
    return jsonFailure(400, 'INVALID_REMOTE_ACTION', 'Remote execution is supported for named server actions only');
  }
  const resolved = resolveRemoteOrigin(request, target, config);
  if (resolved.error || !resolved.origin) return resolved.error!;

  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_REMOTE_BODY_BYTES) {
    return jsonFailure(413, 'PAYLOAD_TOO_LARGE', 'Remote action payload exceeds size limit');
  }

  const headers = new Headers();
  for (const name of SAFE_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');

  const endpoint = `${resolved.origin}/api/server-action/${target.moduleId}/${encodeURIComponent(target.actionName)}`;
  const fetchImpl = (config.siteFetch ?? fetch).bind(globalThis);
  try {
    const upstream = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    return sanitizeUpstreamResponse(upstream);
  } catch {
    // safe: upstream publisher timeout, redirect, or network failure returns 502 JSON without leaking details
    return jsonFailure(502, 'REMOTE_ACTION_UPSTREAM_ERROR', 'Remote action publisher did not answer');
  }
}
