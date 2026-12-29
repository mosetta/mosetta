import type { IRuntimeContextTarget, IWorkerLoader } from '../types';
import { text, toBase64 } from './shared';
import type { IGrants } from './shared';

type TLifetime = Awaited<ReturnType<NonNullable<IGrants['runtimeContext']>>>;

function validRevision(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validLifetime(value: TLifetime): boolean {
  return (value.policy === 'isolated' || value.policy === 'reusable')
    && validRevision(value.revision)
    && (value.handlerRevision === undefined || validRevision(value.handlerRevision));
}

/** Cold invocations can share an immutable graph. Warm globals belong to one project,
 * handler and configuration generation even when the code comes from a shared bundle. */
async function scopedName(name: string, value: TLifetime, target?: IRuntimeContextTarget): Promise<string> {
  const base = value.revision ? `${name}:ctx${value.revision}` : name;
  if (value.policy === 'isolated' || (!target && !value.projectScope)) return base;
  const tuple = JSON.stringify([value.projectScope, target?.kind, target?.id, value.handlerRevision]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tuple));
  return base + ':handler:' + toBase64(new Uint8Array(digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function dispatchLine(input: {
  readonly loader: IWorkerLoader;
  readonly workerName: string;
  readonly runtimeTarget?: IRuntimeContextTarget;
  readonly workerCode: Parameters<IWorkerLoader['get']>[1];
  readonly grants: IGrants;
  readonly request: Request;
  readonly bindings: Record<string, unknown>;
}): Promise<Response> {
  const { loader, workerCode, grants, request, bindings } = input;
  let lifetime;
  try {
    lifetime = await grants.runtimeContext?.(input.runtimeTarget);
    if (grants.runtimeContext && (!lifetime || !validLifetime(lifetime))) {
      return text(503, 'mosetta factory gate: runtime context unavailable');
    }
  } catch {
    // fallback: a registry outage must never permit a switch back to reusable state.
    return text(503, 'mosetta factory gate: runtime context unavailable');
  }
  if (lifetime?.policy === 'isolated' && loader.supportsContextPolicy !== true) {
    return text(503, 'mosetta factory gate: context isolation unavailable');
  }
  const workerName = lifetime ? await scopedName(input.workerName, lifetime, input.runtimeTarget) : input.workerName;
  const isolate = loader.get(workerName, workerCode);
  const props = lifetime && loader.supportsContextPolicy ? { bindings, contextPolicy: lifetime.policy } : { bindings };
  return isolate.getEntrypoint(undefined, { props }).fetch(request);
}
