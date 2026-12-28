import { Errors } from '@mosetta/core';
import { parseTileId } from '@mosetta/core/naming';
import { DiContainer } from '@mosetta/di';
import { parseStoreConnectors } from '@mosetta/stores';
import { NOOP_TELEMETRY, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import { z } from 'zod';
import {
  BLOCK_HEADER, BLOCK_TOKEN, CALLER_TOKEN, DESCRIBE_HEADER, ENDPOINT_HEADER,
  formatClientActionCacheControl, HostContextCodec, IDENTITY_HEADER, JsonServerSerializer, ServerSerializer,
} from '../core/core';
import type { IBlock, ICaller, IEndpointCall } from '../core/core';
import { ADMIN_API_TOKEN } from '../admin';
import { CallerFetchError } from '../core/callerFetch';
import { ServerActionInvariantError } from '../errors';
import { PersonalMemoryClient, PersonalMemoryError, PERSONAL_MEMORY_TOKEN } from '../core/personalMemory';
import { PUBLIC_CACHE_TOKEN, publicCacheOf } from './publicCache';
import { DATABASE_TOKEN, databaseOf } from './database';
import {
  __createSyntheticServerActionToken, __createSyntheticServerEndpointToken,
  ACTION_ABOUT, ServerAction, ServerEndpoint, ServerStreamAction,
} from './definitions';
import type { IMarkedAction, IServerEndpointCall } from './definitions';
import { ServiceDescriber } from './describe';
import { PLATFORM_TOKEN, platformOf } from './platform';
import { ServerActionStreamResponder } from './streamResponder';
import type { TAnyStreamAction } from './streamResponder';
import {
  PROVIDER_ORIGIN_TOKEN, PROVIDERS_TOKEN, REQUEST_TOKEN, SECRETS_TOKEN,
  SecretsAdapter, SITE_TOKEN, TELEMETRY_TOKEN, TILE_HOSTS_TOKEN, tileHostBasesOf,
} from './tokens';
import type { IIsolateContext, IServerActionIsolateEnv } from './tokens';

export { ServerActionStreamResponder } from './streamResponder';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TAnyAction = ServerAction<any, any>;

interface IRequestScope {
  readonly di: DiContainer;
  readonly caller: ICaller | null;
  readonly block: IBlock | null;
  readonly trace: RequestTrace | null;
}

interface IRefusalOptions {
  readonly caller: ICaller | null;
  readonly kind: 'SERVER_ACTION' | 'SERVER_ENDPOINT';
  readonly nameKey: 'actionName' | 'handler';
  readonly name: string;
}

function jsonResponse(body: unknown, options: { readonly status: number; readonly traceId?: string; readonly headers?: Record<string, string> }): Response {
  const { status, traceId, headers } = options;
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(traceId ? { [TRACE_ID_HEADER]: traceId } : {}), ...headers },
  });
}

function errorJsonResponse(error: Record<string, unknown>, status: number, traceId?: string): Response {
  return jsonResponse({ error: traceId ? { ...error, traceId } : error }, { status, traceId });
}

function methodNotAllowedResponse(traceId?: string): Response {
  const error = traceId
    ? { code: 'METHOD_NOT_ALLOWED', message: 'POST required', traceId }
    : { code: 'METHOD_NOT_ALLOWED', message: 'POST required' };
  return jsonResponse({ error }, { status: 405, traceId, headers: { allow: 'POST' } });
}

async function parseActionInput(
  serializer: ServerSerializer,
  request: Request,
  traceId?: string,
): Promise<{ readonly ok: true; readonly input: unknown } | { readonly ok: false; readonly response: Response }> {
  try {
    return { ok: true, input: await serializer.parse(request) };
  } catch (caught) {
    if (caught instanceof ServerActionInvariantError && caught.status === 400) {
      return { ok: false, response: errorJsonResponse({ code: caught.appErrorType, message: caught.publicMessage ?? caught.message }, 400, traceId) };
    }
    if (caught instanceof SyntaxError) {
      return { ok: false, response: errorJsonResponse({ code: 'INVALID_JSON', message: 'Request body must be valid JSON' }, 400, traceId) };
    }
    throw caught;
  }
}

function refusalResponse({ caller, kind, nameKey, name, traceId }: IRefusalOptions & { readonly traceId?: string }): Response {
  const code = caller ? `${kind}_FORBIDDEN` : `${kind}_UNAUTHORIZED`;
  return errorJsonResponse({ code, [nameKey]: name }, caller ? 403 : 401, traceId);
}

function clientCacheHeaderOf(action: TAnyAction): string | null {
  const cache = (action.constructor as unknown as IMarkedAction | null)?.[ACTION_ABOUT]?.about?.cache;
  const client = cache && cache !== 'none' ? cache.client : undefined;
  return client && client.ttlSec > 0 ? formatClientActionCacheControl(client) : null;
}

function withTraceHeader(response: Response, traceId: string | undefined): Response {
  if (!traceId || response.headers.has(TRACE_ID_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.set(TRACE_ID_HEADER, traceId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Builds a fresh request-scoped DI container from the isolate's services and host bindings. */
export class ServerRequestScope {
  static create(
    services: readonly unknown[],
    request: Request,
    env: IServerActionIsolateEnv | undefined,
  ): IRequestScope {
    const di = new DiContainer();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    di.registerServices(...(services as any[]));
    const caller = HostContextCodec.parseCaller(request.headers.get(IDENTITY_HEADER));
    const block = HostContextCodec.parseBlock(request.headers.get(BLOCK_HEADER));
    ServerRequestScope.registerEnvBindings(di, request, env);
    di.registerValueOfToken(CALLER_TOKEN, caller);
    di.registerValueOfToken(BLOCK_TOKEN, block);
    const trace = ServerRequestScope.createTrace(request, env);
    di.registerValueOfToken(TELEMETRY_TOKEN, trace ? trace.handle({ stage: 'action', tile: { side: 'server' } }) : NOOP_TELEMETRY);
    return { di, caller, block, trace };
  }

  private static registerEnvBindings(di: DiContainer, request: Request, env: IServerActionIsolateEnv | undefined): void {
    const cfg = env ?? {};
    if (cfg.PROVIDER_ORIGIN) di.registerValueOfToken(PROVIDER_ORIGIN_TOKEN, cfg.PROVIDER_ORIGIN);
    di.registerValueOfToken(PROVIDERS_TOKEN, parseStoreConnectors(cfg.PROVIDERS, env as Record<string, unknown> | undefined));
    di.registerValueOfToken(TILE_HOSTS_TOKEN, tileHostBasesOf(cfg.TILE_HOSTS, cfg.PROVIDER_ORIGIN));
    di.registerValueOfToken(SECRETS_TOKEN, SecretsAdapter.of(cfg.SECRETS));
    di.registerValueOfToken(PUBLIC_CACHE_TOKEN, publicCacheOf(cfg.CACHE));
    di.registerValueOfToken(DATABASE_TOKEN, databaseOf(cfg.DATABASE));
    di.registerValueOfToken(PLATFORM_TOKEN, platformOf(cfg.PLATFORM));
    di.registerValueOfToken(REQUEST_TOKEN, request);
    di.registerValueOfToken(ADMIN_API_TOKEN, HostContextCodec.siteOfRequest(request, cfg.CALLER_OUTBOUND ?? {
      fetch: () => {
        throw new CallerFetchError(403, 'ADMIN_API_DENIED', 'Administrative delegation is unavailable');
      },
    }));
    di.registerValueOfToken(SITE_TOKEN, HostContextCodec.siteOfRequest(request, cfg.CALLER_OUTBOUND));
    di.registerValueOfToken(PERSONAL_MEMORY_TOKEN, new PersonalMemoryClient(cfg.PERSONAL_MEMORY ?? null));
  }

  private static createTrace(request: Request, env: IServerActionIsolateEnv | undefined): RequestTrace | null {
    if (!env?.TELEMETRY) return null;
    const incomingTraceId = request.headers.get(TRACE_ID_HEADER) ?? '';
    const url = new URL(request.url);
    const prefix = '/api/server-action/';
    let tileMeta: { brand?: string; name?: string; version?: string; side: string } = { side: 'server' };
    if (url.pathname.startsWith(prefix)) {
      const rest = url.pathname.slice(prefix.length);
      const lastSlash = rest.lastIndexOf('/');
      const parsed = lastSlash > 0 ? parseTileId(rest.slice(0, lastSlash)) : null;
      if (parsed) {
        tileMeta = { brand: parsed.pkg, name: parsed.tile, version: parsed.version, side: 'server' };
      }
    }
    return new RequestTrace({ traceId: incomingTraceId || undefined, stage: 'action', host: url.host, path: url.pathname, tile: tileMeta });
  }
}

/** Executes incoming describe, endpoint, streaming-action, and standard server-action requests. */
export class ServerSideRunner {
  constructor(private readonly services: readonly unknown[]) {}

  async fetch(request: Request, env?: IServerActionIsolateEnv, ctx?: IIsolateContext): Promise<Response> {
    let activeTrace: RequestTrace | null = null;
    const incomingTraceId = request.headers.get(TRACE_ID_HEADER)?.trim() || undefined;
    try {
      if (request.headers.get(DESCRIBE_HEADER) === '1') {
        try {
          return jsonResponse(ServiceDescriber.describe(this.services), { status: 200, traceId: incomingTraceId });
        } catch (caught) {
          if (caught instanceof ServerActionInvariantError) {
            return errorJsonResponse({ code: caught.appErrorType, message: caught.message }, caught.status ?? 400, incomingTraceId);
          }
          throw caught;
        }
      }
      const endpoint = HostContextCodec.parseEndpoint(request.headers.get(ENDPOINT_HEADER));
      if (endpoint) {
        return withTraceHeader(await this.serveEndpoint({ request, env, endpoint, traceId: incomingTraceId }), incomingTraceId);
      }
      if (request.method !== 'POST') return methodNotAllowedResponse(incomingTraceId);
      const actionName = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
      const scope = ServerRequestScope.create(this.services, request, env);
      activeTrace = scope.trace;
      const traceId = activeTrace?.traceId || incomingTraceId;
      return withTraceHeader(await this.serveAction({ actionName, request, scope, ctx, traceId }), traceId);
    } catch (caught) {
      // fallback: convert caught isolate error into structured JSON wire response with traceId
      return this.handleFetchError({ request, activeTrace, incomingTraceId, caught });
    } finally {
      this.flushTrace(activeTrace, env, ctx);
    }
  }

  private handleFetchError(options: {
    readonly request: Request;
    readonly activeTrace: RequestTrace | null;
    readonly incomingTraceId?: string;
    readonly caught: unknown;
  }): Response {
    const { request, activeTrace, incomingTraceId, caught } = options;
    const actionName = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
    activeTrace?.error('action.error', 'action', caught, actionName ? { actionName } : undefined);
    const traceId = activeTrace?.traceId || incomingTraceId;
    if (caught instanceof PersonalMemoryError || caught instanceof CallerFetchError) {
      return errorJsonResponse({ code: caught.code, message: caught.message }, caught.status, traceId);
    }
    return errorJsonResponse({ code: 'SERVER_ACTION_FAILED', message: Errors.toError(caught).message }, 500, traceId);
  }

  private flushTrace(trace: RequestTrace | null, env: IServerActionIsolateEnv | undefined, ctx: IIsolateContext | undefined): void {
    if (!trace || !env?.TELEMETRY) return;
    const events = trace.toEvents();
    if (events.length === 0) return;
    const work = Promise.resolve(env.TELEMETRY.emit(events)).catch(() => {
      console.warn('[mosetta server-action] telemetry delivery failed');
    });
    if (ctx?.waitUntil) ctx.waitUntil(work);
  }

  private async serveEndpoint(options: {
    readonly request: Request;
    readonly env: IServerActionIsolateEnv | undefined;
    readonly endpoint: IEndpointCall;
    readonly traceId?: string;
  }): Promise<Response> {
    const { request, env, endpoint, traceId } = options;
    const { di, caller } = ServerRequestScope.create(this.services, request, env);
    let handler: ServerEndpoint;
    try {
      handler = di.getByToken(__createSyntheticServerEndpointToken(endpoint.handler));
    } catch {
      // fallback: unknown endpoint token returns 404 wire refusal
      return errorJsonResponse({ code: 'SERVER_ENDPOINT_NOT_FOUND', handler: endpoint.handler }, 404, traceId);
    }
    const call: IServerEndpointCall = { request, caller, endpoint };
    const authorization = await handler.authorize(call);
    if (authorization instanceof Response) return authorization;
    if (!authorization) return refusalResponse({ caller, kind: 'SERVER_ENDPOINT', nameKey: 'handler', name: endpoint.handler, traceId });
    return handler.handle(call);
  }

  private async serveAction(options: {
    readonly actionName: string;
    readonly request: Request;
    readonly scope: IRequestScope;
    readonly ctx: IIsolateContext | undefined;
    readonly traceId?: string;
  }): Promise<Response> {
    const { actionName, request, scope, ctx, traceId } = options;
    let found: TAnyAction | TAnyStreamAction;
    try {
      found = scope.di.getByToken(__createSyntheticServerActionToken(actionName));
    } catch {
      // fallback: unknown action token returns 404 wire refusal
      return errorJsonResponse({ code: 'SERVER_ACTION_NOT_FOUND', actionName }, 404, traceId);
    }
    const serializer: ServerSerializer = found instanceof ServerStreamAction
      ? new JsonServerSerializer()
      : (found.customSerializer() ?? new JsonServerSerializer());
    const parsed = await parseActionInput(serializer, request, traceId);
    if (!parsed.ok) return parsed.response;
    const validation = found.createSchema({ builder: z }).safeParse(parsed.input);
    if (!validation.success) {
      return errorJsonResponse({ code: 'SERVER_ACTION_VALIDATION', issues: validation.error.issues }, 400, traceId);
    }
    const validInput = validation.data as unknown;
    const authorization = await found.authorize({ input: validInput, caller: scope.caller, request, block: scope.block });
    if (authorization instanceof Response) return authorization;
    if (!authorization) return refusalResponse({ caller: scope.caller, kind: 'SERVER_ACTION', nameKey: 'actionName', name: actionName, traceId });

    if (found instanceof ServerStreamAction) {
      return ServerActionStreamResponder.respond({ action: found, request, input: validInput, block: scope.block, ctx });
    }
    const output = (await found.action({ input: validInput, block: scope.block })) as unknown;
    const serialized = await serializer.serializeIntoString(output as object);
    const cacheControl = clientCacheHeaderOf(found);
    scope.trace?.step('action.ok', 'action', { statusCode: 200, attrs: { actionName } });
    return new Response(serialized.content, {
      status: 200,
      headers: {
        'content-type': serialized.contentType,
        ...(cacheControl ? { 'cache-control': cacheControl } : {}),
      },
    });
  }
}
