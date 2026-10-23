import { Constructable, DiContainer, DiService, SingleDiToken } from '@mosetta/di';
import { parseStoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { z, ZodType } from 'zod';
import {
  BLOCK_HEADER,
  BLOCK_TOKEN,
  CALLER_TOKEN,
  IDENTITY_HEADER,
  JsonServerSerializer,
  parseBlock,
  parseCaller,
  ServerActionToken,
  ServerSerializer,
} from '../core/core';
import type { IBlock, ICaller } from '../core/core';

// re-export the DI essentials a coder needs — so a server module imports everything from
// `@mosetta/server-action/server` (not the legacy @mosetta/di directly).
export { DiInject } from '@mosetta/di';

// The isolate's provider origin — low-level, NON-secret context (an origin string, not a capability),
// registered by the glue from the isolate env. The framework blesses NO write access with it: a writable
// content transport is an opt-in service of a trusted module (`@mosetta/content`).
export const PROVIDER_ORIGIN_TOKEN = new SingleDiToken<string>('PROVIDER_ORIGIN_TOKEN');

// The isolate's providers: the host's registry as an isolate may see it — web entries (an
// address, no secret) and CAPABILITIES (RPC stubs the host granted, `@mosetta/stores`
// capability.ts): no key ever enters the isolate. An action isolate is granted read-write where
// the store allows it; per-module grants are the next layer (ADR-0046).
export const PROVIDERS_TOKEN = new SingleDiToken<readonly IStoreConnector[]>('PROVIDERS_TOKEN');

/** a tile host of the site, as an action may know it: its key and where its public side lies */
export interface ITileHostBase {
  readonly key: string;
  readonly publicBase: string;
}

// The site's TILE HOSTS, the primary first — where each one's public tiles and descriptor lie (no
// secret: browsers load from there). What a module reads to see every tile the site may place (the
// editor's block picker). Always registered: without the host's word, the primary alone, at the
// provider origin.
export const TILE_HOSTS_TOKEN = new SingleDiToken<readonly ITileHostBase[]>('TILE_HOSTS_TOKEN');

/** the host's list of tile hosts, or the primary alone at `origin` — malformed entries are dropped */
export function tileHostBasesOf(value: unknown, origin: string | undefined): ITileHostBase[] {
  const listed = Array.isArray(value)
    ? (value as Partial<ITileHostBase>[]).filter((h): h is ITileHostBase => typeof h?.key === 'string' && typeof h.publicBase === 'string' && Boolean(h.publicBase))
    : [];
  if (listed.length) return listed.map(({ key, publicBase }) => ({ key, publicBase }));
  return origin ? [{ key: 'host', publicBase: origin }] : [];
}

// The project's SECRETS and plain settings, asked for by name — a database token, a mail key, a
// sender address. The host grants the isolate a capability (an RPC stub, `SECRETS` in its env) that
// answers with the value of the narrowest scope naming it for THIS module: `/` (the whole project),
// `/<namespace>`, `/<namespace>/<module>`. No value sits in the env, and a module sees only what it
// asked for. Where the host grants none, `get` throws — saying so, never a silent null.
export interface ISecrets {
  /** the value set for `name` (UPPER_SNAKE_CASE), or null when none is */
  get(name: string): Promise<string | null>;
}

export const SECRETS_TOKEN = new SingleDiToken<ISecrets>('SECRETS_TOKEN');

// The REQUEST an action answers: its address and headers — what the input does not carry, such as
// the caller's address (`cf-connecting-ip` on Cloudflare) or the page it came from (`referer`). Its
// body is the action's input, already read.
export const REQUEST_TOKEN = new SingleDiToken<Request>('REQUEST_TOKEN');

const NO_SECRETS: ISecrets = {
  get: (name) => Promise.reject(new Error(`no secrets here: the host runs this module without them (asked for ${name})`)),
};

/** the env's secrets capability, or the refusal when the host granted none */
function secretsOf(binding: unknown): ISecrets {
  const get = (binding as { get?: unknown } | null | undefined)?.get;
  if (typeof get !== 'function') return NO_SECRETS;
  return { get: (name) => (binding as ISecrets).get(name) };
}

// @mosetta/server-action / server — how a coder authors a server-action module. Bundled into a
// self-contained Web-API monolith and executed in a Worker Loader isolate. DI + decorators
// are kept (the `@mosetta/di` container is Web-clean — explicit-token injection, no reflect-metadata).

export interface ICreateSchema {
  builder: typeof z;
}

export interface IServerActionPayload<TIn> {
  input: TIn;
  /**
   * the block the call came from, as the HOST read it from the page — its settings to trust (the
   * hours a booking form offers), where the input is only what the browser sent; null — the call
   * came from no page, or the host found no such block
   */
  block: IBlock | null;
}

/** what an action's `authorize` decides by */
export interface IServerActionAccess<TIn> {
  /** the input, parsed and valid */
  input: TIn;
  /** what the host vouches for about the caller — its own words — or null: nobody is vouched for */
  caller: ICaller | null;
  /** the request the action answers (its body already read into `input`) */
  request: Request;
  /** the block the call came from, as the host read it from the page — or null */
  block: IBlock | null;
}

export abstract class ServerAction<TIn, TOut> {
  /**
   * WHO MAY CALL IT — every action says so, explicitly: a server action is an address anybody can
   * reach, and nothing in front of it decides for it. `true` lets the call on (open to anyone:
   * `authorize() { return true; }` — said, not forgotten); `false` refuses it — 401 when nobody is
   * vouched for, 403 when somebody is. The caller comes in the host's words, and the model of who
   * may do what is the distribution's own: the framework knows no roles.
   */
  abstract authorize(access: IServerActionAccess<TIn>): boolean | Promise<boolean>;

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

export interface IServerSideDefinition {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  services: { new (...args: any[]): unknown }[];
}

// the server-action isolate's env (stamped at compose time)
export interface IServerActionIsolateEnv {
  readonly PROVIDER_ORIGIN?: string;
  readonly PROVIDERS?: unknown;
  /** the site's tile hosts, `{ key, publicBase }[]` — the primary first (see TILE_HOSTS_TOKEN) */
  readonly TILE_HOSTS?: unknown;
  /** the host's secrets capability for this module (see SECRETS_TOKEN) */
  readonly SECRETS?: unknown;
}

// what the monolith exports and the transport glue calls (same shape as a router module:
// every module kind carries its own aspect and exposes fetch)
export interface IServerSide extends IServerSideDefinition {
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
export function defineServerSide({ services }: IServerSideDefinition): IServerSide {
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
        di.registerValueOfToken(PROVIDERS_TOKEN, parseStoreConnectors(env?.PROVIDERS, env as Record<string, unknown> | undefined));
        di.registerValueOfToken(TILE_HOSTS_TOKEN, tileHostBasesOf(env?.TILE_HOSTS, env?.PROVIDER_ORIGIN));
        // the caller: what the trust boundary vouches for, in its words (null — nobody)
        const caller = parseCaller(request.headers.get(IDENTITY_HEADER));
        di.registerValueOfToken(CALLER_TOKEN, caller);
        // the calling block: what the host read from the page (null — none it could vouch for)
        const block = parseBlock(request.headers.get(BLOCK_HEADER));
        di.registerValueOfToken(BLOCK_TOKEN, block);
        di.registerValueOfToken(SECRETS_TOKEN, secretsOf(env?.SECRETS));
        di.registerValueOfToken(REQUEST_TOKEN, request);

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

        // the action decides who may call it — before it runs, by the valid input and the caller
        if (!(await action.authorize({ input: validation.data as unknown, caller, request, block }))) {
          return caller
            ? json({ error: { code: 'SERVER_ACTION_FORBIDDEN', actionName } }, 403)
            : json({ error: { code: 'SERVER_ACTION_UNAUTHORIZED', actionName } }, 401);
        }

        // the action's TOut is erased at this generic call site — pin to unknown for the serializer
        const output = (await action.action({ input: validation.data as unknown, block })) as unknown;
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

export { BLOCK_TOKEN, CALLER_TOKEN, IDENTITY_HEADER, parseCaller } from '../core/core';
export type { IBlock, ICaller } from '../core/core';
