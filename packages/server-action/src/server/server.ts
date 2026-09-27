import { Constructable, DiContainer, DiService, SingleDiToken } from '@distrojs/di';
import { parseProviders } from '@distrojs/provider';
import type { IProvider } from '@distrojs/provider';
import { z, ZodType } from 'zod';
import {
  CALLER_TOKEN,
  IDENTITY_HEADER,
  JsonServerSerializer,
  parseCaller,
  ServerActionToken,
  ServerSerializer,
} from '../core/core';

// re-export the DI essentials a coder needs — so a server module imports everything from
// `@distrojs/server-action/server` (not the legacy @distrojs/di directly).
export { DiInject } from '@distrojs/di';

// The isolate's provider origin — low-level, NON-secret context (an origin string, not a capability),
// registered by the glue from the isolate env. The framework blesses NO write access with it: a writable
// content transport is an opt-in service of a trusted module (`@distrojs/content`).
export const PROVIDER_ORIGIN_TOKEN = new SingleDiToken<string>('PROVIDER_ORIGIN_TOKEN');

// The isolate's providers: the host's registry as an isolate may see it — web entries (an
// address, no secret) and CAPABILITIES (RPC stubs the host granted, `@distrojs/provider`
// capability.ts): no key ever enters the isolate. An action isolate is granted read-write where
// the store allows it; per-module grants are the next layer (ADR-0046).
export const PROVIDERS_TOKEN = new SingleDiToken<readonly IProvider[]>('PROVIDERS_TOKEN');

// @distrojs/server-action / server — how a coder authors a server-action module. Bundled into a
// self-contained Web-API monolith and executed in a Worker Loader isolate. DI + decorators
// are kept (the `@distrojs/di` container is Web-clean — explicit-token injection, no reflect-metadata).

export interface ICreateSchema {
  builder: typeof z;
}

export interface IServerActionPayload<TIn> {
  input: TIn;
}

export abstract class ServerAction<TIn, TOut> {
  abstract action({ input }: IServerActionPayload<TIn>): Promise<TOut>;

  abstract createSchema(builder: ICreateSchema): ZodType<TIn>;

  customSerializer(): ServerSerializer | undefined {
    return undefined;
  }
}

// Synthetic per-action DI token (derived from the action name) — how the isolate glue resolves the
// concrete action out of the request-scoped container.
export function __createSyntheticServerActionToken<TIn extends {}, TOut>(serverActionName: string) {
  return new SingleDiToken<ServerAction<TIn, TOut>>(`${serverActionName}_server_action`);
}

export function DiServerAction<TIn extends {}, TOut>(serverActionToken: ServerActionToken<TIn, TOut>) {
  return function DiServerActionDecorator(target: Constructable<ServerAction<TIn, TOut>>) {
    const syntheticToken = __createSyntheticServerActionToken<TIn, TOut>(serverActionToken.actionName);
    DiService(syntheticToken)(target);
  };
}

export interface IServerModuleDefinition {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  services: { new (...args: any[]): unknown }[];
}

// the server-action isolate's env (stamped at compose time)
export interface IServerActionIsolateEnv {
  readonly PROVIDER_ORIGIN?: string;
  readonly PROVIDERS?: unknown;
}

// what the monolith exports and the transport glue calls (same shape as a router module:
// every module kind carries its own aspect and exposes fetch)
export interface IServerModule extends IServerModuleDefinition {
  fetch(request: Request, env?: IServerActionIsolateEnv): Promise<Response>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyAction = ServerAction<any, any>;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// The WHOLE execution aspect lives HERE and bundles INTO the monolith: fresh DI per
// request → resolve the action by its synthetic token → parse input (serializer) → Zod-validate →
// run → serialize. One copy of di per isolate; the coder updates the framework lib (and zod) on
// their own release cycle — the glue is pure transport. Errors map to 4xx/5xx JSON.
// Protocol: POST /api/server-action/<full-id>/<actionName>.
export function defineServerActionsModule({ services }: IServerModuleDefinition): IServerModule {
  return {
    services,
    async fetch(request: Request, env?: IServerActionIsolateEnv): Promise<Response> {
      try {
        const actionName = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';

        const di = new DiContainer();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        di.registerServices(...(services as any[]));

        // low-level isolate context (NON-secret provider origin). The framework does NOT register
        // any writable content transport — only a TRUSTED module that includes one in its
        // `services` has write access.
        if (env?.PROVIDER_ORIGIN) {
          di.registerValueOfToken(PROVIDER_ORIGIN_TOKEN, env.PROVIDER_ORIGIN);
        }
        // providers: ALWAYS registered (empty list by default) so the transport's injection
        // never fails; the shape is validated — this is composition data
        di.registerValueOfToken(PROVIDERS_TOKEN, parseProviders(env?.PROVIDERS, env as Record<string, unknown> | undefined));
        // the caller: what the trust boundary verified and handed in (null when nobody signed in)
        di.registerValueOfToken(CALLER_TOKEN, parseCaller(request.headers.get(IDENTITY_HEADER)));

        let action: AnyAction;
        try {
          action = di.getByToken(__createSyntheticServerActionToken(actionName)) as AnyAction;
        } catch {
          return json({ error: { code: 'SERVER_ACTION_NOT_FOUND', actionName } }, 404);
        }

        const serializer: ServerSerializer = action.customSerializer() ?? new JsonServerSerializer();
        const input = await serializer.parse(request);

        const validation = action.createSchema({ builder: z }).safeParse(input);
        if (!validation.success) {
          return json({ error: { code: 'SERVER_ACTION_VALIDATION', issues: validation.error.issues } }, 400);
        }

        // the action's TOut is erased at this generic call site — pin to unknown for the serializer
        const output = (await action.action({ input: validation.data as unknown })) as unknown;
        const serialized = await serializer.serializeIntoString(output as object);
        return new Response(serialized.content, {
          status: 200,
          headers: { 'content-type': serialized.contentType },
        });
      } catch (e) {
        return json(
          { error: { code: 'SERVER_ACTION_FAILED', message: String((e as Error)?.message ?? e) } },
          500,
        );
      }
    },
  };
}

export { CALLER_TOKEN, IDENTITY_HEADER, parseCaller } from '../core/core';
export type { ICaller } from '../core/core';
