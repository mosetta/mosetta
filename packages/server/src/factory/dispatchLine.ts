import type { IWorkerLoader } from '../types';
import { text } from './shared';
import type { IGrants } from './shared';

export async function dispatchLine(input: {
  readonly loader: IWorkerLoader;
  readonly workerName: string;
  readonly workerCode: Parameters<IWorkerLoader['get']>[1];
  readonly grants: IGrants;
  readonly request: Request;
  readonly bindings: Record<string, unknown>;
}): Promise<Response> {
  const { loader, workerCode, grants, request, bindings } = input;
  let lifetime;
  try {
    lifetime = await grants.runtimeContext?.();
  } catch {
    // fallback: a registry outage must never permit a switch back to reusable state.
    return text(503, 'mosetta factory gate: runtime context unavailable');
  }
  if (lifetime?.policy === 'isolated' && loader.supportsContextPolicy !== true) {
    return text(503, 'mosetta factory gate: context isolation unavailable');
  }
  // Re-entering reusable after a policy change must not resurrect pre-isolation globals.
  const workerName = lifetime?.revision ? `${input.workerName}:ctx${lifetime.revision}` : input.workerName;
  const isolate = loader.get(workerName, workerCode);
  const props = lifetime && loader.supportsContextPolicy ? { bindings, contextPolicy: lifetime.policy } : { bindings };
  return isolate.getEntrypoint(undefined, { props }).fetch(request);
}
