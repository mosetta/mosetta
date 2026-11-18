import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IDevContentEnv, IDevContentPrincipal } from './devContentCommands';
import { DEV_CONTENT_PROFILE } from './devContentCommands';
import { DevProjectMemoryFailure, parseDevProjectMemoryCommand } from './devProjectMemory';

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
export const DEV_MEMORY_REVOKE_PATH = '/__mosetta__/dev/session/revoke';

/** The canonical path and principal are selected by devWorker, never decoded or trusted from JSON. */
export async function handleDevProjectMemory(request: Request, env: IDevContentEnv, principal: IDevContentPrincipal | null, path: string): Promise<Response | null> {
  if (![PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH].includes(path)) return null;
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) return json(503, { error: { code: 'LOCAL_PROFILE_REQUIRED' } });
  if (!principal || !/^[a-f0-9]{64}$/.test(principal.session)) return json(403, { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } });
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
  if (new URL(request.url).search) return json(400, { error: { code: 'INVALID_REQUEST' } });
  if (request.headers.has('cookie') && request.headers.get('origin') !== new URL(request.url).origin) return json(403, { error: { code: 'LOCAL_CALLBACK_REFUSED' } });
  const project = env.DEV_CONTENT_PROJECT.get(env.DEV_CONTENT_PROJECT.idFromName(env.DEV_CONTENT_ROOT));
  if (path === DEV_MEMORY_REVOKE_PATH) {
    if (await request.text()) return json(400, { error: { code: 'INVALID_REQUEST' } });
    const reply = await project.revokeSession(principal);
    return json(reply.status, reply.body);
  }
  if (Number(request.headers.get('content-length') ?? 0) > 64 * 1024) return json(413, { error: { code: 'TOO_LARGE' } });
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return json(400, { error: { code: 'INVALID_REQUEST' } });
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 64 * 1024) return json(413, { error: { code: 'TOO_LARGE' } });
  let command;
  try {
    command = parseDevProjectMemoryCommand(JSON.parse(text));
  } catch {
    return json(400, { error: { code: 'INVALID_REQUEST' } });
  }
  try {
    const reply = await project.projectMemory(principal, command);
    return json(reply.status, reply.body);
  } catch (error) {
    return error instanceof DevProjectMemoryFailure ? json(error.status, { error: { code: error.code } }) : json(503, { error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
  }
}
