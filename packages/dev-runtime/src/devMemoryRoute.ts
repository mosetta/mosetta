// Managed-local project memory HTTP route handler (no Durable Objects or cloudflare:workers).
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentProject';
import { DEV_CONTENT_PROFILE } from './devContentRoutes';
import { parseDevProjectMemoryCommand } from './devMemory';
import type { TDevProjectMemoryCommand } from './devMemory';
import { noStoreJson } from './devUtils';
import { DevProjectMemoryFailure } from './errors';

export const DEV_MEMORY_REVOKE_PATH = '/__mosetta__/dev/session/revoke';

async function handleMemoryCommandRequest(
  request: Request,
  principal: IDevContentPrincipal,
  project: NonNullable<IDevContentEnv['DEV_CONTENT_PROJECT']>,
): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > 64 * 1024) {
    return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
  }
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 64 * 1024) {
    return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
  }
  let command: TDevProjectMemoryCommand;
  try {
    command = parseDevProjectMemoryCommand(JSON.parse(text));
  } catch {
    // fallback: malformed JSON or invalid memory command schema maps to 400 INVALID_REQUEST.
    return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  }
  try {
    const reply = await project.projectMemory(principal, command);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: map typed failures to their status/code and unexpected failures to 503.
    return error instanceof DevProjectMemoryFailure
      ? noStoreJson(error.status, { error: { code: error.code } })
      : noStoreJson(503, { error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
  }
}

/** The canonical path and principal are selected by devServer, never decoded or trusted from JSON. */
export async function handleDevProjectMemory(
  ...[request, env, principal, reqPath]: [
    request: Request,
    env: IDevContentEnv,
    principal: IDevContentPrincipal | null,
    path: string,
  ]
): Promise<Response | null> {
  if (![PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH].includes(reqPath)) return null;
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    return noStoreJson(503, { error: { code: 'LOCAL_PROFILE_REQUIRED' } });
  }
  if (!principal || !/^[a-f0-9]{64}$/.test(principal.session)) {
    return noStoreJson(403, { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } });
  }
  if (request.method !== 'POST') return noStoreJson(405, { error: { code: 'METHOD' } });
  if (new URL(request.url).search) return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  if (request.headers.has('cookie') && request.headers.get('origin') !== new URL(request.url).origin) {
    return noStoreJson(403, { error: { code: 'LOCAL_CALLBACK_REFUSED' } });
  }
  const project = env.DEV_CONTENT_PROJECT;
  if (reqPath === DEV_MEMORY_REVOKE_PATH) {
    if (await request.text()) return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
    const reply = await project.revokeSession(principal);
    return noStoreJson(reply.status, reply.body);
  }
  return handleMemoryCommandRequest(request, principal, project);
}
