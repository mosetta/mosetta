import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import { DEV_CONTENT_PROFILE } from './devContentTypes';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentTypes';
import { parseDevProjectMemoryCommand } from './devProjectMemory';
import type { TDevProjectMemoryCommand } from './devProjectMemory';
import { isHex64, noStoreJson, utf8ByteLength } from './devShared';
import { devMemoryFailure } from './errors';

export const DEV_MEMORY_REVOKE_PATH = '/__mosetta__/dev/session/revoke';

const MAX_MEMORY_BODY_BYTES = 64 * 1024;

function preflightMemoryRequest(
  request: Request,
  env: IDevContentEnv,
  principal: IDevContentPrincipal | null,
): Response | null {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    return noStoreJson(503, { error: { code: 'LOCAL_PROFILE_REQUIRED' } });
  }
  if (!principal || !isHex64(principal.session)) {
    return noStoreJson(403, { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } });
  }
  if (request.method !== 'POST') {
    return noStoreJson(405, { error: { code: 'METHOD' } });
  }
  const url = new URL(request.url);
  if (url.search) {
    return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  }
  if (request.headers.has('cookie') && request.headers.get('origin') !== url.origin) {
    return noStoreJson(403, { error: { code: 'LOCAL_CALLBACK_REFUSED' } });
  }
  return null;
}

async function parseMemoryCommandBody(request: Request): Promise<TDevProjectMemoryCommand | Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_MEMORY_BODY_BYTES) {
    return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
  }
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  }
  const text = await request.text();
  if (utf8ByteLength(text) > MAX_MEMORY_BODY_BYTES) {
    return noStoreJson(413, { error: { code: 'TOO_LARGE' } });
  }
  try {
    return parseDevProjectMemoryCommand(JSON.parse(text));
  } catch {
    // safe: malformed JSON or schema validation failure maps to 400 INVALID_REQUEST
    return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
  }
}

/** The canonical path and principal are selected by devWorker, never decoded or trusted from JSON. */
export async function handleDevProjectMemory(
  ...[request, env, principal, path]: [request: Request, env: IDevContentEnv, principal: IDevContentPrincipal | null, path: string]
): Promise<Response | null> {
  if (path !== PROJECT_MEMORY_PATH && path !== DEV_MEMORY_REVOKE_PATH) return null;
  const rejected = preflightMemoryRequest(request, env, principal);
  if (rejected) return rejected;
  const project = env.DEV_CONTENT_PROJECT!.get(env.DEV_CONTENT_PROJECT!.idFromName(env.DEV_CONTENT_ROOT!));
  if (path === DEV_MEMORY_REVOKE_PATH) {
    if (await request.text()) return noStoreJson(400, { error: { code: 'INVALID_REQUEST' } });
    const reply = await project.revokeSession(principal!);
    return noStoreJson(reply.status, reply.body);
  }
  const parsed = await parseMemoryCommandBody(request);
  if (parsed instanceof Response) return parsed;
  try {
    const reply = await project.projectMemory(principal!, parsed);
    return noStoreJson(reply.status, reply.body);
  } catch (error) {
    // fallback: translate DevProjectMemoryFailure or unexpected actor failures into wire JSON
    return devMemoryFailure(error);
  }
}
