import { IdentityError } from '@mosetta/identity';
import type { IRootCodeIoConfig } from '../authorities/codeIoRuntime';
import { ownerCodeStores } from './gcDelegation';
import { parseOperatorGcPayload, runOperatorGc } from './gcRunner';
import { clampOptionalInt } from './gcTypes';
import type { IGcRunResult } from './gcTypes';

type TForward = (body: Record<string, unknown>) => Promise<Response>;

async function contentResult(response: Response, apply: boolean): Promise<IGcRunResult> {
  if (!response.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const result = await response.json() as IGcRunResult & { contentOnly?: boolean };
  if (!result?.ok || !result.contentOnly || !Array.isArray(result.projects) || !result.summary || result.applied !== apply) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return result;
}

/** Preserve the public response shape without constructing one large JSON string. */
function gcResponse(result: IGcRunResult): Response {
  const { projects, ...summary } = result;
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(JSON.stringify(summary).slice(0, -1) + ',"projects":['));
    },
    pull(controller) {
      if (index >= projects.length) {
        controller.enqueue(encoder.encode(']}'));
        controller.close();
        return;
      }
      const chunk = projects.slice(index, index + 16).map((plan) => JSON.stringify(plan)).join(',');
      controller.enqueue(encoder.encode((index ? ',' : '') + chunk));
      index += 16;
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } });
}

/** Only project IDs and the GC policy cross the internal boundary. The platform
 * owns content/media and SQL sweeps. The publishing API owns the code stores. */
export async function operatorGcApi(request: Request, codeIo: (() => IRootCodeIoConfig) | undefined, forward: TForward): Promise<Response> {
  const config = codeIo?.();
  if (!config) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const payload = parseOperatorGcPayload(await request.json().catch(() => null));
  const apply = payload.apply === true;
  const graceHours = clampOptionalInt(payload.graceWindowHours, 0, 24 * 90);
  const result = await runOperatorGc({
    database: config.database,
    providers: (project) => ownerCodeStores(config, project),
    contentFetch: config.storeFetch ?? fetch,
    bindingInventory: config.bindingInventory,
    projectSubdomain: typeof payload.project === 'string' ? payload.project : undefined,
    keepRevisions: clampOptionalInt(payload.keepRevisions, 1, 100),
    ...(graceHours === undefined ? {} : { graceWindowMs: graceHours * 3_600_000 }),
    apply,
    loadContent: async (referenceProjects, nowMs) => contentResult(await forward({ ...payload, referenceProjects, nowMs }), apply),
  });
  return gcResponse(result);
}
