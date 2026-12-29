import { ENTITY_NAME_RE } from '@mosetta/content';
import { parseTileId } from '@mosetta/core/naming';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import type { IRuntimeContextTarget } from '@mosetta/server/types';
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

function validTarget(kind: string | null, id: string | null): IRuntimeContextTarget | undefined {
  if (!id || id.length > 512) return undefined;
  if (kind === 'ssr') return ENTITY_NAME_RE.test(id) ? { kind, id } : undefined;
  if (kind !== 'action') return undefined;
  const slash = id.indexOf('/', id.startsWith('@') ? id.indexOf('/') + 1 : 0);
  const end = id.lastIndexOf('/');
  const action = id.slice(end + 1);
  if (slash <= 0 || end <= slash || action === '.' || action === '..' || !/^[A-Za-z0-9_.-]+$/.test(action)) return undefined;
  const parsed = parseTileId(`${id.slice(0, slash)}@0/${id.slice(slash + 1, end)}/server`);
  return parsed ? { kind, id } : undefined;
}

/** A chooser needs names only. Never expose the descriptors, providers or source URLs. */
export function runtimeTargets(
  pages: readonly string[],
  offers: readonly IOfferingModule[],
): IRuntimeContextTarget[] {
  const targets = new Map<string, IRuntimeContextTarget>();
  const add = (kind: IRuntimeContextTarget['kind'], id: string) => {
    const target = validTarget(kind, id);
    if (target) targets.set(`${kind}:${id}`, target);
  };
  for (const page of pages) add('ssr', page);
  for (const offer of offers) {
    const parsed = parseTileId(offer.module);
    if (!parsed || parsed.facet !== 'server' || parsed.version === 'live') continue;
    for (const item of [...offer.actions, ...offer.handlers]) add('action', `${parsed.pkg}/${parsed.tile}/${item.name}`);
  }
  return [...targets.values()];
}

interface IAccess {
  readonly ownerId: string | null;
  readonly catalog: () => Promise<IRuntimeContextTarget[]>;
}

async function storePolicy(
  here: NonNullable<IHostConfig['runtimeContext']>,
  ownerId: string,
  change: { readonly policy: unknown; readonly target?: IRuntimeContextTarget },
): Promise<Response> {
  const { policy, target } = change;
  let saved;
  if (target && here.setHandler && (policy === 'isolated' || policy === 'reusable' || policy === 'inherit')) {
    saved = await here.setHandler(ownerId, target, policy);
  } else if (!target && (policy === 'isolated' || policy === 'reusable')) {
    saved = await here.set(ownerId, policy);
  } else {
    return reply(400, { error: { code: 'INVALID_CONTEXT_POLICY' } });
  }
  if (!saved) return reply(403, { error: { code: target ? 'CONTEXT_POLICY_DENIED' : 'OWNER_ONLY' } });
  return reply(200, { contextPolicy: policy });
}

/** Owner-only preferences. A stricter host policy can still enforce isolation. */
export async function handleProjectRuntimeContext(
  request: Request,
  here: IHostConfig['runtimeContext'],
  { ownerId, catalog }: IAccess,
): Promise<Response> {
  if (!ownerId) return reply(403, { error: { code: 'OWNER_ONLY' } });
  if (!here) return reply(501, { error: { code: 'CONTEXT_POLICY_UNSUPPORTED' } });
  try {
    const params = new URL(request.url).searchParams;
    if (request.method === 'GET' && params.size === 1 && params.get('catalog') === '1') {
      return reply(200, { targets: await catalog() });
    }
    const target = params.size === 2 ? validTarget(params.get('kind'), params.get('id')) : undefined;
    if (params.size && !target) return reply(400, { error: { code: 'INVALID_CONTEXT_TARGET' } });
    if (target && !here.setHandler) return reply(501, { error: { code: 'CONTEXT_POLICY_UNSUPPORTED' } });
    if (request.method === 'GET') {
      const { policy, revision, handlerPolicy, handlerRevision } = await here.read(target);
      return reply(200, { contextPolicy: policy, revision, handlerPolicy, handlerRevision });
    }
    if (request.method !== 'PUT') return reply(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
    return await storePolicy(here, ownerId, { target, policy: await requestedPolicy(request) });
  } catch {
    // fallback: do not expose database diagnostics or retry a write with an uncertain outcome.
    return reply(503, { error: { code: 'CONTEXT_POLICY_UNAVAILABLE' } });
  }
}

export function runtimeContextFor(platform: IPortablePlatformConfig, projectId: string): IHostConfig['runtimeContext'] {
  // Memoize only inside this event, including an SSR recomposition. Never cache the
  // preference in a public project snapshot or a pooled runner.
  if (typeof platform.loader?.supportsContextPolicy !== 'boolean') return undefined;
  const contexts = platform.registry.runtimeContexts;
  const reads = new Map<string, ReturnType<typeof contexts.read>>();
  return {
    read: async (target) => {
      const key = target ? `${target.kind}:${target.id}` : '';
      const pending = reads.get(key) ?? contexts.read(projectId, target);
      reads.set(key, pending);
      return { ...await pending, projectScope: projectId };
    },
    set: async (actorId, policy) => {
      const saved = await contexts.set(projectId, actorId, policy);
      reads.clear();
      return saved;
    },
    setHandler: async (actorId, target, policy) => {
      const saved = await contexts.setHandler(projectId, actorId, target, policy);
      reads.clear();
      return saved;
    },
  };
}
