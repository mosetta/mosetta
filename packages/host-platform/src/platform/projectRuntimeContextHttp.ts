import type { IHostConfig } from '../host/hostConfigTypes';
import type { IPortablePlatformConfig } from '../wiring/platformWiringConfig';
import { readBoundedBody } from './readBoundedBody';

export const RUNTIME_CONTEXT_PATH = '/__mosetta__/runtime-context';

function reply(status: number, payload: object): Response {
  return Response.json(payload, { status, headers: { 'cache-control': 'private, no-store' } });
}

async function requestedPolicy(request: Request): Promise<unknown> {
  try {
    const body = await readBoundedBody(request, 1024);
    if (!body) return null;
    const raw: unknown = JSON.parse(new TextDecoder().decode(body));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1) return null;
    return Object.hasOwn(raw, 'contextPolicy') ? (raw as { contextPolicy: unknown }).contextPolicy : null;
  } catch {
    // fallback: malformed or incomplete request bodies cannot alter the project.
    return null;
  }
}

/** Owner-only project preference. A stricter host policy can still enforce isolation. */
export async function handleProjectRuntimeContext(
  request: Request,
  here: IHostConfig['runtimeContext'],
  ownerId: string | null,
): Promise<Response> {
  if (!ownerId) return reply(403, { error: { code: 'OWNER_ONLY' } });
  if (!here) return reply(501, { error: { code: 'CONTEXT_POLICY_UNSUPPORTED' } });
  try {
    if (request.method === 'GET') {
      const { policy, revision } = await here.read();
      return reply(200, { contextPolicy: policy, revision });
    }
    if (request.method !== 'PUT') return reply(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    const policy = await requestedPolicy(request);
    if (policy !== 'isolated' && policy !== 'reusable') return reply(400, { error: { code: 'INVALID_CONTEXT_POLICY' } });
    if (!await here.set(ownerId, policy)) return reply(403, { error: { code: 'OWNER_ONLY' } });
    return reply(200, { contextPolicy: policy });
  } catch {
    // fallback: do not expose database diagnostics or retry a write with an uncertain outcome.
    return reply(503, { error: { code: 'CONTEXT_POLICY_UNAVAILABLE' } });
  }
}

export function runtimeContextFor(platform: IPortablePlatformConfig, projectId: string): IHostConfig['runtimeContext'] {
  // Memoize only inside this event, including an SSR recomposition. Never cache the
  // preference in a public project snapshot or a pooled runner.
  let lifetime: ReturnType<typeof platform.registry.runtimeContexts.read> | undefined;
  return typeof platform.loader?.supportsContextPolicy === 'boolean' ? {
    read: () => lifetime ??= platform.registry.runtimeContexts.read(projectId),
    set: async (actorId, policy) => {
      const saved = await platform.registry.runtimeContexts.set(projectId, actorId, policy);
      lifetime = undefined;
      return saved;
    },
  } : undefined;
}
