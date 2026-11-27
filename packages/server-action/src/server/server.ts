import { PersonalMemoryClient, PersonalMemoryError, PERSONAL_MEMORY_TOKEN } from '../core/personalMemory';
import { CallerFetchError } from '../core/callerFetch';
import type { ICallerFetch } from '../core/callerFetch';
import { NOOP_TELEMETRY, RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry';
import type { ITelemetry, ITelemetryEvent } from '@mosetta/telemetry';
/**
 * @doc Writing a server side
 *
 * How a tile's server side is written (`@mosetta/server-action/server`): classes extending
 * `ServerAction`, each marked `@DiServerAction(token)` with the token the browser side calls it
 * by, gathered in `defineServerSide({ services })` as the side's default export. Every action
 * declares three things: `createSchema` — the shape of its input, checked before anything runs;
 * `authorize` — who may call it, decided explicitly for every action; `action` — what it does
 * with the valid input. The side is bundled into one self-contained module the host runs in an
 * isolate; services it needs — the project's secrets, the request, the site's stores — come
 * through constructor injection by token. The browser side calls it with
 * {@link @mosetta/react/serverAction|useServerAction}.
 */

/**
 * @topic Authorization
 *
 * An action is an address anybody can reach, and nothing in front of it decides for it — so
 * `authorize` is required, never implied. It is given the valid `input`, the `caller` the host
 * vouches for (null — nobody), the `request` and the `block` the call came from. `true` lets the
 * call on (open to anyone: say so, `authorize() { return true; }`); `false` refuses it — 401 when
 * nobody is vouched for, 403 when somebody is. The caller is an open set of claims in the host's
 * words — on the platform, who they are and `may`: what they may do on the site, asked with `can`
 * (`@mosetta/server-action/access`) — and the framework knows no permission's meaning: a site
 * reads the claims by its own model.
 */

/**
 * @topic Secrets and the request
 *
 * `SECRETS_TOKEN` gives `ISecrets`: `get('MAIL_KEY')` answers the value set in the site's settings
 * for this tile — a value never sits in the code or the environment, and a tile sees only what it
 * asks for by name; where the host grants none, `get` throws, saying so. `REQUEST_TOKEN` is the
 * request itself — its headers and address, the body already read into the input. `BLOCK_TOKEN`
 * and `CALLER_TOKEN` hold the block and the caller for a service that is not the action itself.
 */

/**
 * @topic Actions as tools and addresses
 *
 * The second argument of `@DiServerAction(token, about)` says what the action is for in a line
 * (`description`) and what the site's editors may do with it: `tool: true` offers it to the
 * site's assistants, which call it as the person they signed in as (`readOnly` lets an assistant
 * call it without asking first); `address: true` (or `{ route: '/api/orders' }`) lets the editors
 * give it a route of its own — a request there comes to it as a call, the body its input, a GET's
 * query its input — a JSON API without a handler. `authorize` decides either way.
 */

/**
 * @topic Handlers
 *
 * A `ServerEndpoint` marked `@DiServerEndpoint(name, about)` answers at one of the site's
 * addresses whole: it gets the `request` unread, the `caller` and the `endpoint` the request came
 * to (with the settings its editors gave that address), and answers a Response of its own making —
 * a webhook, a feed, a hand-written protocol, an MCP server. `about.settings` is a schema of what
 * an address pointed at it keeps; the workbench shows a form of it. Like an action, it says who may
 * call it in `authorize`.
 */

/**
 * @topic Streaming actions on the server
 *
 * A `ServerStreamAction` marked `@DiServerStreamAction(token, about)` answers with events: its
 * `stream({ input, block, signal, emit })` sends each with `emit` and returns when it is done — the
 * stream ends then; a throw ends it with an error the browser side reads. `authorize` and
 * `createSchema` are an action's: a refused call never starts a stream. `signal` aborts when the
 * reader goes away — pass it to the model call or the fetch in flight and stop; `emit` after that
 * does nothing. The work is not cut off mid-step when the reader leaves: it gets the signal and
 * finishes cleanly (`finally` runs — count what it spent there). While the action is quiet the
 * stream says nothing every few seconds: a long step (a build of a minute) keeps its connection,
 * and a reader who left is noticed within those seconds.
 */

/**
 * @example A booking action with a secret
 *
 * ```ts
 * import { DiInject, DiServerAction, defineServerSide, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';
 * import type { ICreateSchema, ISecrets, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
 * import { bookToken } from './bookingCommon';
 * import type { IBookingInput } from './bookingCommon';
 *
 * @DiServerAction(bookToken, { description: 'Books a slot', tool: true })
 * class BookAction extends ServerAction<IBookingInput, { ok: boolean }> {
 *   constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) {
 *     super();
 *   }
 *
 *   authorize(_access: IServerActionAccess<IBookingInput>) {
 *     return true; // a visitor's form
 *   }
 *
 *   createSchema({ builder }: ICreateSchema) {
 *     return builder.object({ name: builder.string().min(1), email: builder.string().email(), slot: builder.string() });
 *   }
 *
 *   async action({ input, block }: IServerActionPayload<IBookingInput>) {
 *     const hours = (block?.settings.hours ?? []) as string[];
 *     if (!hours.includes(input.slot)) return { ok: false }; // not a time this form offers
 *     const token = await this.secrets.get('CALENDAR_TOKEN');
 *     return { ok: Boolean(token) };
 *   }
 * }
 *
 * export default defineServerSide({ services: [BookAction] });
 * ```
 */

/**
 * @pitfall Trust the block, validate the input
 *
 * The input is whatever the browser sent — anybody can send anything. What the site's author set
 * on the block (the hours a form offers, the address a contact form writes to) comes in `block`,
 * read by the host from the page, and `block` is null when the call came from no page, from a
 * block not on the published page, or from another palette or version. An action that needs the
 * block's settings refuses then; it never falls back to something the input says.
 */

import { Constructable, DiContainer, DiService, SingleDiToken } from '@mosetta/di';
import { parseStoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { z, ZodType } from 'zod';
/** Trusted schema builder for server-owned domain adapters. */
export { z as serverSchemaBuilder };
import {
  BLOCK_HEADER,
  BLOCK_TOKEN,
  CALLER_TOKEN,
  DESCRIBE_HEADER,
  ENDPOINT_HEADER,
  IDENTITY_HEADER,
  JsonServerSerializer,
  parseBlock,
  parseCaller,
  parseEndpoint,
  ServerActionStreamToken,
  siteOfRequest,
  ServerActionToken,
  ServerSerializer,
  STREAM_BEAT_FRAME,
  STREAM_CONTENT_TYPE,
  STREAM_END_FRAME,
  streamErrorFrame,
  streamEventFrame,
} from '../core/core';
import type { IBlock, ICaller, IDescribedAction, IDescribedHandler, IDescribedPermission, IEndpointCall, IModuleDescription, ISiteOfCall } from '../core/core';
import { jsonSchemaOf } from './jsonSchema';
import { DATABASE_TOKEN, databaseOf } from './database';
import { PLATFORM_TOKEN, platformOf } from './platform';
export { PLATFORM_TOKEN, PLATFORM_BINDING, PLATFORM_CONTROL_ORIGIN, PlatformOperations, PlatformControlError, platformOf } from './platform';
export type { IPlatformOperations, IPlatformAccount, IPlatformProject, IPlatformSite, IPlatformSiteIcon, IPlatformMoveIn, IPlatformGithubStatus, IPlatformRepository, IPlatformGithubGo, IPlatformGithubDone, TPlatformGithubTo } from './platform';
export { createPlatformStartSchemas } from './platformStart';
export type { IPlatformStartSchemas, TPlatformStartCommand, TPlatformStartInput } from './platformStart';

// the project's database (database.ts): the D1-shaped client over the stub the host grants
export { DATABASE_TOKEN, databaseOf, parameterOf } from './database';
export type { IDatabase, IDatabaseMeta, IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration, IPreparedStatement, TDatabaseValue } from './database';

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

// THE SITE A CALL WORKS FOR: its origin and the caller's key there, as the host said it (see
// `siteOfRequest`) — an action calls that site's actions through its `fetch`, as the caller.
export const SITE_TOKEN = new SingleDiToken<ISiteOfCall>('SITE_TOKEN');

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
   * may do what is the distribution's own: the framework knows no roles. An explicit Response
   * ends authorization before execution, for example a uniform 404 for hidden and missing content.
   */
  abstract authorize(access: IServerActionAccess<TIn>): boolean | Response | Promise<boolean | Response>;

  abstract action({ input }: IServerActionPayload<TIn>): Promise<TOut>;

  abstract createSchema(builder: ICreateSchema): ZodType<TIn>;

  customSerializer(): ServerSerializer | undefined {
    return undefined;
  }
}

/** what a streaming action works with */
export interface IServerStreamPayload<TIn, TEvent> {
  input: TIn;
  /** the block the call came from, as the host read it from the page — or null (as an action's) */
  block: IBlock | null;
  /** aborted when nobody reads any more — the tab closed, the reader stopped it: stop working and spending */
  signal: AbortSignal;
  /** sends an event; once the reader left, it does nothing */
  emit(event: TEvent): void;
}

/**
 * An action that answers with a STREAM of events (`ServerActionStreamToken`): who may call it and
 * what it takes are decided as for any action, before the stream begins; `stream` sends events with
 * `emit` and returns when it is done. A throw ends the stream with an error frame.
 */
export abstract class ServerStreamAction<TIn, TEvent> {
  /** who may call it — as an action's `authorize`: decided before the stream begins */
  abstract authorize(access: IServerActionAccess<TIn>): boolean | Response | Promise<boolean | Response>;

  abstract createSchema(builder: ICreateSchema): ZodType<TIn>;

  abstract stream(payload: IServerStreamPayload<TIn, TEvent>): Promise<void>;
}

// Synthetic per-action DI token (derived from the action name) — how the isolate glue resolves the
// concrete action out of the request-scoped container.
export function __createSyntheticServerActionToken<TIn extends {}, TOut>(serverActionName: string) {
  return new SingleDiToken<ServerAction<TIn, TOut>>(`${serverActionName}_server_action`);
}

/**
 * What an action says about itself where people and assistants pick it — the workbench's palette,
 * an assistant's address (MCP) listing it as a tool. Said once, beside the action's name.
 */
export interface IServerActionAbout {
  /** what it does, in a line a person or an assistant reads to pick it */
  readonly description: string;
  /**
   * offered as a TOOL of the site's assistants: its editors may put it on an assistant's address,
   * where it goes by this name (the action's own name when true). Who may call it is still its
   * `authorize`: an assistant calls it as the person it signed in as.
   */
  readonly tool?: boolean | { readonly name?: string };
  /** it only reads — an assistant may call it without asking the person first */
  readonly readOnly?: boolean;
  /**
   * offered at an ADDRESS of the site: its editors may give it a route of its own (`/api/orders`),
   * a request there comes to it as a call (the body its input; a GET's query, its input) — a JSON
   * API without a handler. `route` — the one it suggests
   */
  readonly address?: boolean | { readonly route?: string };
  /**
   * operation this action declares for its palette's permission catalogue: collected at build time
   * into the distribution descriptor; runtime enforcement remains explicit in `authorize()`.
   */
  readonly permission?: IDescribedPermission;
}

/** what a handler says about itself where its editors pick it */
export interface IServerEndpointAbout {
  /** what its editors call it where they pick it (`RSS feed`) — its name when it says none */
  readonly title?: string;
  readonly description: string;
  /** the route it suggests for its address (`/feed.xml`) — its editors decide */
  readonly route?: string;
  /**
   * what an address pointed at it keeps in its settings — as a block's settings are its placement's,
   * an address's are the handler's: the workbench shows a form of them (the tile's editor side
   * `Endpoint`, else a form drawn from this schema), the handler reads them as `endpoint.settings`
   */
  readonly settings?: (builder: typeof z) => ZodType<unknown>;
  /**
   * operation this handler declares for its palette's permission catalogue: collected at build time
   * into the distribution descriptor; runtime enforcement remains explicit in `authorize()`.
   */
  readonly permission?: IDescribedPermission;
}

const ACTION_ABOUT = Symbol.for('mosetta.server-action.about');
const ENDPOINT_ABOUT = Symbol.for('mosetta.server-endpoint.about');

interface IMarkedAction {
  [ACTION_ABOUT]?: { readonly name: string; readonly about: IServerActionAbout | null; readonly stream?: boolean };
}

interface IMarkedEndpoint {
  [ENDPOINT_ABOUT]?: { readonly name: string; readonly about: IServerEndpointAbout | null };
}

export function DiServerAction<TIn extends {}, TOut>(serverActionToken: ServerActionToken<TIn, TOut>, about?: IServerActionAbout) {
  return function DiServerActionDecorator(target: Constructable<ServerAction<TIn, TOut>>) {
    const syntheticToken = __createSyntheticServerActionToken<TIn, TOut>(serverActionToken.actionName);
    DiService(syntheticToken)(target);
    (target as unknown as IMarkedAction)[ACTION_ABOUT] = { name: serverActionToken.actionName, about: about ?? null };
  };
}

/**
 * A streaming action of this module, by its token's name. `about.description` says what it does;
 * it is offered neither as a tool nor at an address — an assistant and a route take one answer.
 */
export function DiServerStreamAction<TIn extends {}, TEvent>(token: ServerActionStreamToken<TIn, TEvent>, about?: Pick<IServerActionAbout, 'description' | 'permission'>) {
  return function DiServerStreamActionDecorator(target: Constructable<ServerStreamAction<TIn, TEvent>>) {
    DiService(__createSyntheticServerActionToken(token.actionName))(target as unknown as Constructable<ServerAction<TIn, unknown>>);
    (target as unknown as IMarkedAction)[ACTION_ABOUT] = {
      name: token.actionName,
      about: about ? { description: about.description, ...(about.permission ? { permission: about.permission } : {}) } : null,
      stream: true,
    };
  };
}

/** what a handler decides by and answers: the request whole, who calls, and which address it came to */
export interface IServerEndpointCall {
  readonly request: Request;
  /** what the host vouches for about the caller — or null: nobody is vouched for */
  readonly caller: ICaller | null;
  /** the address the request came to, as the runner read it from the published site */
  readonly endpoint: IEndpointCall;
}

/**
 * A HANDLER: what answers at one of the site's ADDRESSES — a webhook, a feed, a hand-written
 * protocol. Its editors point a route at it (the workbench's API), and the request comes to it
 * whole: method, headers, the body unread. It answers with a Response of its own making — status,
 * headers, a stream. Like an action, it says who may call it (`authorize`, explicitly): an address
 * is public, and nothing in front of it decides for it.
 */
export abstract class ServerEndpoint {
  /** `true` lets the request on (anybody); `false` refuses it — 401 when nobody is vouched for, 403 when somebody is */
  abstract authorize(call: IServerEndpointCall): boolean | Response | Promise<boolean | Response>;

  abstract handle(call: IServerEndpointCall): Promise<Response>;
}

/** the synthetic DI token a handler is found by */
export function __createSyntheticServerEndpointToken(name: string) {
  return new SingleDiToken<ServerEndpoint>(`${name}_server_endpoint`);
}

/** a handler of this module, by the name its addresses point at */
export function DiServerEndpoint(name: string, about?: IServerEndpointAbout) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error(`a handler's name is a word: ${name}`);
  return function DiServerEndpointDecorator(target: Constructable<ServerEndpoint>) {
    DiService(__createSyntheticServerEndpointToken(name))(target);
    (target as unknown as IMarkedEndpoint)[ENDPOINT_ABOUT] = { name, about: about ?? null };
  };
}

/** the input schema an action declares — read off its prototype: describing never constructs it */
function inputSchemaOf(target: unknown): Record<string, unknown> {
  try {
    const prototype = (target as { prototype?: { createSchema?: (b: ICreateSchema) => ZodType<unknown> } }).prototype;
    const schema = prototype?.createSchema?.call(Object.create(prototype ?? null), { builder: z });
    return jsonSchemaOf(schema as never);
  } catch {
    return {};
  }
}

/** what a module offers: every action and handler it holds, in its author's words */
export function describeServices(services: readonly unknown[]): IModuleDescription {
  const actions: IDescribedAction[] = [];
  const handlers: IDescribedHandler[] = [];
  const declared = new Map<string, IDescribedPermission>();
  const collectPermission = (permission: IDescribedPermission | undefined) => {
    if (!permission) return;
    const existing = declared.get(permission.name);
    if (existing) {
      if (existing.target !== permission.target || existing.title !== permission.title || existing.about !== permission.about) {
        throw new Error(`conflicting permission declaration for "${permission.name}"`);
      }
      return;
    }
    declared.set(permission.name, { name: permission.name, target: permission.target, title: permission.title, about: permission.about });
  };
  for (const service of services) {
    const action = (service as IMarkedAction | null)?.[ACTION_ABOUT];
    if (action?.stream) {
      collectPermission(action.about?.permission);
      actions.push({
        name: action.name,
        description: action.about?.description ?? '',
        input: inputSchemaOf(service),
        stream: true,
        ...(action.about?.permission ? { permission: action.about.permission } : {}),
      });
    } else if (action) {
      const tool = action.about?.tool;
      collectPermission(action.about?.permission);
      actions.push({
        name: action.name,
        description: action.about?.description ?? '',
        input: inputSchemaOf(service),
        ...(tool ? { tool: typeof tool === 'object' && tool.name ? tool.name : action.name } : {}),
        ...(action.about?.readOnly ? { readOnly: true } : {}),
        ...(action.about?.address ? { address: typeof action.about.address === 'object' && action.about.address.route ? { route: action.about.address.route } : {} } : {}),
        ...(action.about?.permission ? { permission: action.about.permission } : {}),
      });
    }
    const endpoint = (service as IMarkedEndpoint | null)?.[ENDPOINT_ABOUT];
    if (endpoint) {
      let settings: Record<string, unknown> | null = null;
      try {
        settings = endpoint.about?.settings ? jsonSchemaOf(endpoint.about.settings(z) as never) : null;
      } catch {
        settings = null;
      }
      collectPermission(endpoint.about?.permission);
      handlers.push({
        name: endpoint.name,
        ...(endpoint.about?.title ? { title: endpoint.about.title } : {}),
        description: endpoint.about?.description ?? '',
        ...(endpoint.about?.route ? { route: endpoint.about.route } : {}),
        ...(settings ? { settings } : {}),
        ...(endpoint.about?.permission ? { permission: endpoint.about.permission } : {}),
      });
    }
  }
  const permissions = [...declared.values()];
  return { actions, handlers, ...(permissions.length ? { permissions } : {}) };
}

export interface IServerSideDefinition {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  services: { new (...args: any[]): unknown }[];
}

/** The host's telemetry capability for this request (falls back to NOOP_TELEMETRY). */
export const TELEMETRY_TOKEN = new SingleDiToken<ITelemetry>('TELEMETRY_TOKEN');
export type { ITelemetry };

/** Optional RPC sink provided by a host to forward action telemetry events out of the isolate. */
export interface ITelemetryRpc {
  emit(events: readonly ITelemetryEvent[]): Promise<void> | void;
}

// the server-action isolate's env (stamped at compose time)
export interface IServerActionIsolateEnv {
  readonly PROVIDER_ORIGIN?: string;
  readonly PROVIDERS?: unknown;
  /** the site's tile hosts, `{ key, publicBase }[]` — the primary first (see TILE_HOSTS_TOKEN) */
  readonly TILE_HOSTS?: unknown;
  /** the host's secrets capability for this module (see SECRETS_TOKEN) */
  readonly SECRETS?: unknown;
  /** the host's database capability for this project (see DATABASE_TOKEN) */
  readonly DATABASE?: unknown;
  /** Optional host telemetry sink for structured logs, metrics, and events emitted by actions. */
  readonly TELEMETRY?: ITelemetryRpc | null;
  /** Fresh host callback authority from this invocation, never static module data. */
  readonly CALLER_OUTBOUND?: ICallerFetch | null;
  readonly PERSONAL_MEMORY?: ICallerFetch | null;
  readonly PLATFORM?: ICallerFetch | null;
}

/** what the runtime lends a request beyond its answer: work that goes on after it (as a Worker's ctx) */
export interface IIsolateContext {
  waitUntil(work: Promise<unknown>): void;
}

// what the monolith exports and the transport glue calls (same shape as a router module:
// every module kind carries its own aspect and exposes fetch)
export interface IServerSide extends IServerSideDefinition {
  fetch(request: Request, env?: IServerActionIsolateEnv, ctx?: IIsolateContext): Promise<Response>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyAction = ServerAction<any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyStreamAction = ServerStreamAction<any, any>;

/**
 * How often a quiet stream says nothing. Twice useful: the way does not close a silent connection
 * (Cloudflare drops ~100 s of silence), and a reader who left is noticed only when something is
 * written to them — so a quiet action learns it within this long and stops.
 */
const STREAM_BEAT_MS = 5_000;

/**
 * A streaming action's answer: events as `emit` sends them, the end or the failure last. The work
 * goes on while somebody reads; when the reader goes away (the stream is cancelled — the tab closed,
 * the reader stopped) or the request's own signal aborts, the action's signal aborts.
 */
function streamAnswer(action: AnyStreamAction, request: Request, input: unknown, block: IBlock | null, ctx: IIsolateContext | undefined): Response {
  const encoder = new TextEncoder();
  const stop = new AbortController();
  let open = true;
  let beat: ReturnType<typeof setInterval> | null = null;
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const finish = (): void => {
    open = false;
    if (beat !== null) clearInterval(beat);
    beat = null;
  };
  const send = (frame: string): void => {
    if (!open) return;
    try {
      channel.enqueue(encoder.encode(frame));
    } catch {
      finish();
      stop.abort();
    }
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      channel = controller;
    },
    cancel() {
      finish();
      stop.abort();
    },
  });
  const gone = (): void => {
    finish();
    stop.abort();
  };
  request.signal?.addEventListener?.('abort', gone);
  beat = setInterval(() => send(STREAM_BEAT_FRAME), STREAM_BEAT_MS);
  const work = (async () => {
    try {
      await action.stream({ input, block, signal: stop.signal, emit: (event: unknown) => send(streamEventFrame(event)) });
      send(STREAM_END_FRAME);
    } catch (e) {
      if (e instanceof PersonalMemoryError || e instanceof CallerFetchError) {
        const safe = new CallerFetchError(e.status, e.code, e.message.slice(0, 1024));
        send(streamErrorFrame({ code: safe.code, status: safe.status, message: safe.message }));
      } else send(streamErrorFrame({ code: 'SERVER_ACTION_FAILED', message: String((e as Error)?.message ?? e) }));
    } finally {
      request.signal?.removeEventListener?.('abort', gone);
      const wasOpen = open;
      finish();
      if (wasOpen) {
        try {
          channel.close();
        } catch {
          // the reader cancelled meanwhile
        }
      }
    }
  })();
  // the work is lent past the answer: a reader who leaves would otherwise take it down mid-step —
  // with no chance to stop cleanly (its signal) and finish what must be (counting what it spent)
  ctx?.waitUntil(work);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': `${STREAM_CONTENT_TYPE}; charset=utf-8`, 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  });
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** a request's container: the module's services and what the host gives this request */
function requestScope(services: readonly unknown[], request: Request, env: IServerActionIsolateEnv | undefined) {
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
  di.registerValueOfToken(DATABASE_TOKEN, databaseOf(env?.DATABASE));
  di.registerValueOfToken(PLATFORM_TOKEN, platformOf(env?.PLATFORM));
  di.registerValueOfToken(REQUEST_TOKEN, request);
  di.registerValueOfToken(SITE_TOKEN, siteOfRequest(request, env?.CALLER_OUTBOUND));
  di.registerValueOfToken(PERSONAL_MEMORY_TOKEN, new PersonalMemoryClient(env?.PERSONAL_MEMORY ?? null));
  const incomingTraceId = request.headers.get(TRACE_ID_HEADER) ?? '';
  const url = new URL(request.url);
  const trace = env?.TELEMETRY
    ? new RequestTrace({
      traceId: incomingTraceId || undefined,
      stage: 'action',
      host: url.host,
      path: url.pathname,
      tile: { side: 'server' },
    })
    : null;
  di.registerValueOfToken(TELEMETRY_TOKEN, trace ? trace.handle({ stage: 'action', tile: { side: 'server' } }) : NOOP_TELEMETRY);
  return { di, caller, block, trace };
}

/** a request that came to one of the site's addresses: its handler answers it whole */
async function serveEndpoint(services: readonly unknown[], request: Request, env: IServerActionIsolateEnv | undefined, endpoint: IEndpointCall): Promise<Response> {
  const { di, caller } = requestScope(services, request, env);
  let handler: ServerEndpoint;
  try {
    handler = di.getByToken(__createSyntheticServerEndpointToken(endpoint.handler));
  } catch {
    return json({ error: { code: 'SERVER_ENDPOINT_NOT_FOUND', handler: endpoint.handler } }, 404);
  }
  const call: IServerEndpointCall = { request, caller, endpoint };
  const authorization = await handler.authorize(call);
  if (authorization instanceof Response) return authorization;
  if (!authorization) {
    return caller
      ? json({ error: { code: 'SERVER_ENDPOINT_FORBIDDEN', handler: endpoint.handler } }, 403)
      : json({ error: { code: 'SERVER_ENDPOINT_UNAUTHORIZED', handler: endpoint.handler } }, 401);
  }
  return handler.handle(call);
}

// The WHOLE execution aspect lives HERE and bundles INTO the monolith: fresh DI per
// request → resolve the action by its synthetic token → parse input (serializer) → Zod-validate →
// run → serialize. One copy of di per isolate; the coder updates the framework lib (and zod) on
// their own release cycle — the glue is pure transport. Errors map to 4xx/5xx JSON.
// Protocol: POST /api/server-action/<full-id>/<actionName>; a request the runner marks as come to
// one of the site's addresses (ENDPOINT_HEADER) goes to the handler it names; the runner's question
// what the module offers (DESCRIBE_HEADER) is answered with its actions and handlers.
export function defineServerSide({ services }: IServerSideDefinition): IServerSide {
  return {
    services,
    async fetch(request: Request, env?: IServerActionIsolateEnv, ctx?: IIsolateContext): Promise<Response> {
      let activeTrace: RequestTrace | null = null;
      const flushTrace = (): void => {
        if (!activeTrace || !env?.TELEMETRY) return;
        const events = activeTrace.toEvents();
        if (events.length === 0) return;
        const work = Promise.resolve(env.TELEMETRY.emit(events)).catch(() => undefined);
        if (ctx?.waitUntil) ctx.waitUntil(work);
      };
      try {
        if (request.headers.get(DESCRIBE_HEADER) === '1') return json(describeServices(services), 200);
        const endpoint = parseEndpoint(request.headers.get(ENDPOINT_HEADER));
        if (endpoint) return await serveEndpoint(services, request, env, endpoint);

        const actionName = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
        const { di, caller, block, trace } = requestScope(services, request, env);
        activeTrace = trace;

        let found: AnyAction | AnyStreamAction;
        try {
          found = di.getByToken(__createSyntheticServerActionToken(actionName));
        } catch {
          return json({ error: { code: 'SERVER_ACTION_NOT_FOUND', actionName } }, 404);
        }

        if (found instanceof ServerStreamAction) {
          const input = await new JsonServerSerializer().parse(request);
          const valid = found.createSchema({ builder: z }).safeParse(input);
          if (!valid.success) return json({ error: { code: 'SERVER_ACTION_VALIDATION', issues: valid.error.issues } }, 400);
          const authorization = await found.authorize({ input: valid.data as unknown, caller, request, block });
          if (authorization instanceof Response) return authorization;
          if (!authorization) {
            return caller
              ? json({ error: { code: 'SERVER_ACTION_FORBIDDEN', actionName } }, 403)
              : json({ error: { code: 'SERVER_ACTION_UNAUTHORIZED', actionName } }, 401);
          }
          return streamAnswer(found, request, valid.data as unknown, block, ctx);
        }
        const action = found;

        const serializer: ServerSerializer = action.customSerializer() ?? new JsonServerSerializer();
        const input = await serializer.parse(request);

        const validation = action.createSchema({ builder: z }).safeParse(input);
        if (!validation.success) {
          return json({ error: { code: 'SERVER_ACTION_VALIDATION', issues: validation.error.issues } }, 400);
        }

        // the action decides who may call it — before it runs, by the valid input and the caller
        const authorization = await action.authorize({ input: validation.data as unknown, caller, request, block });
        if (authorization instanceof Response) return authorization;
        if (!authorization) {
          return caller
            ? json({ error: { code: 'SERVER_ACTION_FORBIDDEN', actionName } }, 403)
            : json({ error: { code: 'SERVER_ACTION_UNAUTHORIZED', actionName } }, 401);
        }

        // the action's TOut is erased at this generic call site — pin to unknown for the serializer
        const output = (await action.action({ input: validation.data as unknown, block })) as unknown;
        const serialized = await serializer.serializeIntoString(output as object);
        activeTrace?.step('action.ok', 'action', { statusCode: 200, attrs: { actionName } });
        return new Response(serialized.content, {
          status: 200,
          headers: { 'content-type': serialized.contentType },
        });
      } catch (e) {
        activeTrace?.error('action.error', 'action', e);
        if (e instanceof PersonalMemoryError || e instanceof CallerFetchError) return json({ error: { code: e.code, message: e.message } }, e.status);
        return json(
          { error: { code: 'SERVER_ACTION_FAILED', message: String((e as Error)?.message ?? e) } },
          500,
        );
      } finally {
        flushTrace();
      }
    },
  };
}

export { BLOCK_TOKEN, CALLER_TOKEN, IDENTITY_HEADER, parseCaller, ServerActionStreamToken, siteOfRequest } from '../core/core';
export type { ISiteCode, ISiteOfCall } from '../core/core';
export type { IBlock, ICaller, IDescribedAction, IDescribedHandler, IDescribedPermission, IEndpointCall, IModuleDescription } from '../core/core';
export { jsonSchemaOf } from './jsonSchema';

export { CodeIoStore, CodeIoSession, CodeIoRefused, CODE_IO_ORIGIN, CODE_IO_ERROR, CODE_IO_META } from './codeIo';
