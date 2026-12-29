import type { IIdentityRequestCaller } from '@mosetta/identity';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { callerOutboundThrough } from './callerOutbound';
import type { IHostConfig } from './hostConfigTypes';
import type { ICapabilityEvaluation } from './hostExecution';
import { IdentityError } from '@mosetta/identity';
import { boundedBody } from './hostHeaders';

export interface IPaletteService {
  readonly palette: string;
  readonly alias: string;
  readonly endpoint: string;
  readonly secret: string;
  readonly header: string;
}

/** Private installation binding. Only the authenticated host callback can select a project. */
export interface IPaletteInvocation {
  readonly palette: string;
  readonly projectId: string;
}

export function bindingPrefix(alias: string): string {
  return '/__mosetta__/bindings/' + alias + '/';
}

/** The database name never comes from the action or its input. Scope it across releases. */
export async function paletteDatabaseId(invocation: IPaletteInvocation): Promise<string> {
  const key = JSON.stringify([invocation.projectId, invocation.palette]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return 'palette-' + Array.from(digest.subarray(0, 20), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function fetchPaletteService(
  request: Request,
  invocation: IPaletteInvocation,
  service?: IPaletteService,
): Promise<Response> {
  if (!service || service.palette !== invocation.palette || !invocation.projectId) throw new IdentityError('FORBIDDEN');
  const url = new URL(request.url);
  const prefix = bindingPrefix(service.alias);
  const operation = url.pathname.slice(prefix.length);
  if (!url.pathname.startsWith(prefix) || !/^[a-z][a-z0-9-]{0,62}$/.test(operation)
    || !['GET', 'POST'].includes(request.method)) throw new IdentityError('FORBIDDEN');
  const target = new URL(service.endpoint.replace(/\/+$/, '') + '/' + operation);
  target.search = url.search;
  const bytes = request.method === 'POST' ? await boundedBody(request, 96 * 1024) : undefined;
  if (bytes === null) return new Response(null, { status: 413 });
  // Rebuild both directions. Never forward cookies, a delegated pass or a redirect.
  const response = await fetch(target, {
    method: request.method, redirect: 'error', body: bytes,
    headers: {
      'content-type': 'application/json',
      'x-mosetta-project-id': invocation.projectId,
      [service.header]: service.secret,
    },
    signal: AbortSignal.timeout(15_000),
  });
  return new Response(response.body, {
    status: response.status, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  });
}

interface IServiceAction extends IPaletteInvocation {
  readonly database?: IRequestExecution['database'];
  readonly request: Request;
  readonly target: IExecutionTarget;
  readonly ctx?: IHostContext;
  readonly caller: IIdentityRequestCaller | null;
  readonly evaluation?: ICapabilityEvaluation;
}

export function serviceExecution(
  config: Pick<IHostConfig, 'paletteService'>,
  action: IServiceAction,
): IRequestExecution {
  const { caller, ctx, request, projectId, palette, target, evaluation } = action;
  if (!caller?.current.may.some((grant) => grant.projectId === projectId) || target.source.provider?.startsWith('ext/')
    || !evaluation?.needsOutbound) throw new IdentityError('FORBIDDEN');
  const service = config.paletteService;
  const binding = { projectId, palette };
  // Preserve the evaluated grant and its read-only wrapper across the callback.
  const database = action.database ?? null;
  const callerOutbound = service?.palette === palette ? callerOutboundThrough(ctx, {
    binding, credential: null, expiresAtMs: null,
    destinations: [{ origin: new URL(request.url).origin, paths: [
      { path: bindingPrefix(service.alias), prefix: true, methods: ['GET', 'POST'] },
    ] }],
  }) : null;
  return { request, database, callerOutbound, secrets: null, store: () => null, stripBlock: true };
}
