import { Errors } from '@mosetta/core';
import { DiContainer } from '@mosetta/di';
import { parseStoreConnectors } from '@mosetta/stores';
import { NOOP_TELEMETRY, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry';
import { z } from 'zod';
import {
  BLOCK_HEADER,
  BLOCK_TOKEN,
  CALLER_TOKEN,
  DESCRIBE_HEADER,
  ENDPOINT_HEADER,
  HostContextCodec,
  IDENTITY_HEADER,
  JsonServerSerializer,
  ServerSerializer,
} from '../core/core';
import type { IBlock, ICaller, IEndpointCall } from '../core/core';
import { CallerFetchError } from '../core/callerFetch';
import { PersonalMemoryClient, PersonalMemoryError, PERSONAL_MEMORY_TOKEN } from '../core/personalMemory';
import { DATABASE_TOKEN, databaseOf } from './database';
import {
  __createSyntheticServerActionToken,
  __createSyntheticServerEndpointToken,
  ServerAction,
  ServerEndpoint,
  ServerStreamAction,
} from './definitions';
import type { IServerEndpointCall } from './definitions';
import { ServiceDescriber } from './describe';
import { PLATFORM_TOKEN, platformOf } from './platform';
import { ServerActionStreamResponder } from './streamResponder';
import type { TAnyStreamAction } from './streamResponder';
import {
  PROVIDER_ORIGIN_TOKEN,
  PROVIDERS_TOKEN,
  REQUEST_TOKEN,
  SECRETS_TOKEN,
  SecretsAdapter,
  SITE_TOKEN,
  TELEMETRY_TOKEN,
  TILE_HOSTS_TOKEN,
  tileHostBasesOf,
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

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function refusalResponse({ caller, kind, nameKey, name }: IRefusalOptions): Response {
  const code = caller ? `${kind}_FORBIDDEN` : `${kind}_UNAUTHORIZED`;
  return jsonResponse({ error: { code, [nameKey]: name } }, caller ? 403 : 401);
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
    di.registerValueOfToken(DATABASE_TOKEN, databaseOf(cfg.DATABASE));
    di.registerValueOfToken(PLATFORM_TOKEN, platformOf(cfg.PLATFORM));
    di.registerValueOfToken(REQUEST_TOKEN, request);
    di.registerValueOfToken(SITE_TOKEN, HostContextCodec.siteOfRequest(request, cfg.CALLER_OUTBOUND));
    di.registerValueOfToken(PERSONAL_MEMORY_TOKEN, new PersonalMemoryClient(cfg.PERSONAL_MEMORY ?? null));
  }

  private static createTrace(request: Request, env: IServerActionIsolateEnv | undefined): RequestTrace | null {
    if (!env?.TELEMETRY) return null;
    const incomingTraceId = request.headers.get(TRACE_ID_HEADER) ?? '';
    const url = new URL(request.url);
    return new RequestTrace({
      traceId: incomingTraceId || undefined,
      stage: 'action',
      host: url.host,
      path: url.pathname,
      tile: { side: 'server' },
    });
  }
}

/** Executes incoming describe, endpoint, streaming-action, and standard server-action requests. */
export class ServerSideRunner {
  constructor(private readonly services: readonly unknown[]) {}

  async fetch(request: Request, env?: IServerActionIsolateEnv, ctx?: IIsolateContext): Promise<Response> {
    let activeTrace: RequestTrace | null = null;
    try {
      if (request.headers.get(DESCRIBE_HEADER) === '1') {
        return jsonResponse(ServiceDescriber.describe(this.services), 200);
      }
      const endpoint = HostContextCodec.parseEndpoint(request.headers.get(ENDPOINT_HEADER));
      if (endpoint) return await this.serveEndpoint(request, env, endpoint);

      const actionName = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
      const scope = ServerRequestScope.create(this.services, request, env);
      activeTrace = scope.trace;
      return await this.serveAction({ actionName, request, scope, ctx });
    } catch (caught) {
      activeTrace?.error('action.error', 'action', caught);
      if (caught instanceof PersonalMemoryError || caught instanceof CallerFetchError) {
        return jsonResponse({ error: { code: caught.code, message: caught.message } }, caught.status);
      }
      return jsonResponse({ error: { code: 'SERVER_ACTION_FAILED', message: Errors.toError(caught).message } }, 500);
    } finally {
      this.flushTrace(activeTrace, env, ctx);
    }
  }

  private flushTrace(trace: RequestTrace | null, env: IServerActionIsolateEnv | undefined, ctx: IIsolateContext | undefined): void {
    if (!trace || !env?.TELEMETRY) return;
    const events = trace.toEvents();
    if (events.length === 0) return;
    const work = Promise.resolve(env.TELEMETRY.emit(events)).catch(() => undefined);
    if (ctx?.waitUntil) ctx.waitUntil(work);
  }

  private async serveEndpoint(request: Request, env: IServerActionIsolateEnv | undefined, endpoint: IEndpointCall): Promise<Response> {
    const { di, caller } = ServerRequestScope.create(this.services, request, env);
    let handler: ServerEndpoint;
    try {
      handler = di.getByToken(__createSyntheticServerEndpointToken(endpoint.handler));
    } catch {
      // fallback: unknown endpoint token returns 404 wire refusal
      return jsonResponse({ error: { code: 'SERVER_ENDPOINT_NOT_FOUND', handler: endpoint.handler } }, 404);
    }
    const call: IServerEndpointCall = { request, caller, endpoint };
    const authorization = await handler.authorize(call);
    if (authorization instanceof Response) return authorization;
    if (!authorization) return refusalResponse({ caller, kind: 'SERVER_ENDPOINT', nameKey: 'handler', name: endpoint.handler });
    return handler.handle(call);
  }

  private async serveAction(options: {
    readonly actionName: string;
    readonly request: Request;
    readonly scope: IRequestScope;
    readonly ctx: IIsolateContext | undefined;
  }): Promise<Response> {
    const { actionName, request, scope, ctx } = options;
    let found: TAnyAction | TAnyStreamAction;
    try {
      found = scope.di.getByToken(__createSyntheticServerActionToken(actionName));
    } catch {
      // fallback: unknown action token returns 404 wire refusal
      return jsonResponse({ error: { code: 'SERVER_ACTION_NOT_FOUND', actionName } }, 404);
    }
    const serializer: ServerSerializer = found instanceof ServerStreamAction
      ? new JsonServerSerializer()
      : (found.customSerializer() ?? new JsonServerSerializer());
    const input = await serializer.parse(request);
    const validation = found.createSchema({ builder: z }).safeParse(input);
    if (!validation.success) {
      return jsonResponse({ error: { code: 'SERVER_ACTION_VALIDATION', issues: validation.error.issues } }, 400);
    }
    const validInput = validation.data as unknown;
    const authorization = await found.authorize({ input: validInput, caller: scope.caller, request, block: scope.block });
    if (authorization instanceof Response) return authorization;
    if (!authorization) return refusalResponse({ caller: scope.caller, kind: 'SERVER_ACTION', nameKey: 'actionName', name: actionName });

    if (found instanceof ServerStreamAction) {
      return ServerActionStreamResponder.respond({ action: found, request, input: validInput, block: scope.block, ctx });
    }
    const output = (await found.action({ input: validInput, block: scope.block })) as unknown;
    const serialized = await serializer.serializeIntoString(output as object);
    scope.trace?.step('action.ok', 'action', { statusCode: 200, attrs: { actionName } });
    return new Response(serialized.content, { status: 200, headers: { 'content-type': serialized.contentType } });
  }
}
