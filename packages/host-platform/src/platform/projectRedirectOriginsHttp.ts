import { RedirectPolicy } from '@mosetta/core/internal';

export const REDIRECT_ORIGINS_PATH = '/__mosetta__/redirect-origins';

export interface IProjectRedirectOriginsHere {
  list(): Promise<readonly string[]> | readonly string[];
  set(origins: readonly string[]): Promise<boolean>;
  readonly canonicalOrigin?: string | null;
  readonly authOrigin?: string | null;
  readonly invalidate?: () => void;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    // fallback: unreadable JSON body returns null -> 400
    return null;
  }
}

/** HTTP handler for `/__mosetta__/redirect-origins` (read for members, update strictly for owners). */
export async function handleProjectRedirectOrigins(
  request: Request,
  here: IProjectRedirectOriginsHere | null | undefined,
  owner: boolean,
): Promise<Response> {
  if (!here) {
    return json(501, { error: { code: 'NO_REDIRECT_ORIGINS', message: 'This host does not manage allowed redirect origins here' } });
  }
  const meta = {
    owner,
    canonicalOrigin: here.canonicalOrigin ?? null,
    authOrigin: here.authOrigin ?? null,
  };
  if (request.method === 'GET') {
    const origins = await here.list();
    return json(200, { origins, ...meta });
  }
  if (request.method !== 'PUT') {
    return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or PUT' } });
  }
  if (!owner) {
    return json(403, { error: { code: 'OWNER_ONLY', message: 'Only project owners can manage allowed redirect origins' } });
  }
  const body = await readBody(request);
  if (!body || !Array.isArray(body.origins)) {
    return json(400, { error: { code: 'INVALID_REDIRECT_ORIGIN', message: 'Expected { origins: string[] }' } });
  }
  const normalized = RedirectPolicy.normalizeAllowedOrigins(body.origins);
  if (normalized === null) {
    return json(400, {
      error: {
        code: 'INVALID_REDIRECT_ORIGIN',
        message: 'Each entry must be an HTTPS origin (https://login.example.com) or a safe HTTPS wildcard subdomain (https://*.example.com).',
      },
    });
  }
  const saved = await here.set(normalized);
  if (!saved) {
    return json(404, { error: { code: 'NOT_FOUND', message: 'Project not found' } });
  }
  here.invalidate?.();
  return json(200, { origins: normalized, ...meta });
}
