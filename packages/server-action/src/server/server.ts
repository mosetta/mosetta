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
 *
 * ![Request flow through FactoryGate into isolated Site Line (SSR) and Action Line (Server Action) portable serverless V8 isolates.](../../../server/docs-assets/server-pipeline-serverless.jpg "Server Pipeline & Serverless Isolates")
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
 * (`description`), what host capabilities it needs (`capabilities` / `optionalCapabilities`), and
 * what the site's editors may do with it: `tool: true` offers it to the site's assistants, which
 * call it as the person they signed in as (`readOnly` lets an assistant call it without asking
 * first); `address: true` (or `{ route: '/api/orders' }`) lets the editors give it a route of its
 * own — a request there comes to it as a call, the body its input, a GET's query its input — a
 * JSON API without a handler. `authorize` decides either way.
 *
 * Both action decorators accept `mcp: { name: 'read_orders', description: 'List orders', readOnly: true }`.
 * The build stores this declaration next to the Zod input schema and requested capabilities.
 * Project discovery uses the caller's current allowances. A read-only hint never authorizes a call.
 *
 * Host capabilities (`TActionCapability`):
 * - Site resources: `'content.read'`, `'content.write'`, `'media.read'`, `'media.write'`,
 *   `'previews.share'`, `'code.read'`, `'code.manage'`, `'repositories.read'`, `'database.read'`,
 *   `'database.write'`, `'actions.invoke'`, `'admin.api'`.
 * - Local isolate runtime: `'block.settings'` (reads the calling block's settings via
 *   `x-mosetta-block-origin`; requires `blockContext: true` on the matching `ServerActionToken`,
 *   verified at `mosetta build`) and `'secrets'` (reads sealed palette secrets via `SECRETS_TOKEN`).
 * - Actions without `'block.settings'` skip `BlockReader` on the server and deduplicate queries
 *   page-wide on the client automatically.
 * - Disabling a required capability via host policy fails closed with `403 FORBIDDEN` before the
 *   isolate runs; disabling an optional capability runs the action without that grant so it can
 *   degrade cleanly.
 *
 * Declarative caching (`cache`, default `'none'`):
 * - `cache: { client: { ttlSec, swrSec? } }` caches successful read-only responses strictly in the
 *   calling user's browser (`Cache-Control: private, max-age=...`), safe for personalized reads and
 *   automatically cleared on invalidation or sign-out.
 * - `cache: { server: { ttlSec } }` caches public, non-personalized responses in the host's shared
 *   response cache keyed by project, action, palette version, and canonical arguments. The host
 *   strips `Cookie`, `Authorization`, and caller identity before invoking the action, and the build
 *   preflight rejects combining `cache.server` with permissions, private capabilities, or caller/session checks.
 * - Both `server` and `client` may be declared together for public reads that also benefit from
 *   local browser reuse.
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
 * @DiServerAction(bookToken, { description: 'Books a slot', tool: true, capabilities: ['block.settings'] })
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

import { z } from 'zod';
import type { IServerSide, IServerSideDefinition } from './definitions';
import { ServerSideRunner } from './runtime';

/** @internal Trusted schema builder for server-owned domain adapters. */
export { z as serverSchemaBuilder };

export { DiInject } from '@mosetta/di';
export type { ITelemetry } from '@mosetta/telemetry-core';

export {
  SECRETS_TOKEN,
  REQUEST_TOKEN,
  SITE_TOKEN,
  TELEMETRY_TOKEN,
} from './tokens';
/** @internal Host-side provider/runner tokens — not part of Author SDK. */
export {
  PROVIDER_ORIGIN_TOKEN,
  PROVIDERS_TOKEN,
  TILE_HOSTS_TOKEN,
  tileHostBasesOf,
  SecretsAdapter,
} from './tokens';
export type {
  ISecrets,
} from './tokens';
/** @internal */
export type {
  ITileHostBase,
  ITelemetryRpc,
  IServerActionIsolateEnv,
  IIsolateContext,
} from './tokens';

export {
  ServerAction,
  ServerStreamAction,
  DiServerAction,
  DiServerStreamAction,
  ServerEndpoint,
  DiServerEndpoint,
} from './definitions';
export type {
  ICreateSchema,
  IServerActionPayload,
  IServerActionAccess,
  IServerStreamPayload,
  IServerActionAbout,
  IServerEndpointAbout,
  IServerEndpointCall,
  IServerSideDefinition,
  IServerSide,
} from './definitions';

/** @internal Host isolate runtime classes — not part of Author SDK. */
export { ServiceDescriber } from './describe';
/** @internal */
export { ServerActionStreamResponder, ServerRequestScope, ServerSideRunner } from './runtime';

export function defineServerSide({ services }: IServerSideDefinition): IServerSide {
  const runner = new ServerSideRunner(services);
  return {
    services,
    fetch: (request, env, ctx) => runner.fetch(request, env, ctx),
  };
}

/** @internal First-party cabinet/platform control plane — not part of Author SDK. */
export { PLATFORM_TOKEN, PLATFORM_BINDING, PLATFORM_CONTROL_ORIGIN, PlatformOperations, PlatformControlError, platformOf } from './platform';
/** @internal */
export type { IPlatformOperations, IPlatformAccount, IPlatformProject, IPlatformSite, IPlatformSiteIcon, IPlatformMoveIn, IPlatformGithubStatus, IPlatformRepository, IPlatformGithubGo, IPlatformGithubDone, TPlatformGithubTo } from './platform';
/** @internal */
export { createPlatformStartSchemas } from './platformStart';
/** @internal */
export type { IPlatformStartSchemas, TPlatformStartCommand, TPlatformStartInput } from './platformStart';
export { PUBLIC_CACHE_TOKEN } from './publicCache';
export type { IPublicCache, TPublicCacheValue } from './publicCache';
export { DATABASE_TOKEN } from './database';
/** @internal */
export { databaseOf, parameterOf } from './database';
export type { IDatabase, IDatabaseMeta, IDatabaseQuery, IDatabaseStatement, IMigration, IPreparedStatement, TDatabaseValue } from './database';
/** @internal */
export type { IDatabaseRpc } from './database';
export { ACTION_CAPABILITIES, BLOCK_TOKEN, CALLER_TOKEN, ServerActionStreamToken } from '../core/core';
/** @internal */
export { HostContextCodec, IDENTITY_HEADER } from '../core/core';
export type { ISiteCode, ISiteOfCall, IBlock, ICaller, IDescribedAction, IDescribedHandler, IDescribedPermission, IEndpointCall, IModuleDescription, IServerActionCacheConfig, IServerActionClientCache, IServerActionServerCache, TActionCapability, TServerActionCache } from '../core/core';
/** @internal */
export { ZodJsonSchemaConverter } from './jsonSchema';
/** @internal */
export { CodeIoStore, CodeIoSession, CodeIoRefused, CODE_IO_ORIGIN, CODE_IO_ERROR, CODE_IO_META } from './codeIo';
export { ServerActionError } from '../errors';
/** @internal */
export { ServerActionInvariantError } from '../errors';
