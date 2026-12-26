/**
 * @doc The server-action contract
 *
 * What a tile's browser side and server side share (`@mosetta/server-action/core`): the
 * `ServerActionToken` — the carrier of one action's name and its input and output types, kept in
 * the tile's common file and imported by both sides; `EServerActionStart` — who starts a call
 * (the browser as the block renders, the block by hand, the server during a render); the request
 * and result shapes on the wire, and the serializers that read and write them. An action is
 * reached at `/api/server-action/<server tile id>/<action>`: the id names the palette, the tile and
 * its version, so a page always calls the server side released with its blocks.
 */

/**
 * @topic The token
 *
 * `new ServerActionToken<TIn, TOut>({ actionName })` names the action; the server side implements
 * it under that name, the browser side calls it through the token. `serverModuleName` points at
 * another tile's server side when the action does not live beside the calling block (left out,
 * the server side of the same tile). `tags` label what a query of the action answers, and
 * `invalidates` names the tags a successful mutation makes stale — every cached query carrying one
 * is fetched again. Set `blockContext: true` only when the server action reads the calling block's
 * settings (`capabilities: ['block.settings']` or `optionalCapabilities: ['block.settings']` on
 * `@DiServerAction`; mismatches fail `mosetta build`). Tokens without `blockContext: true`
 * deduplicate queries page-wide and omit `x-mosetta-block-origin`. A `customSerializer` replaces
 * JSON on the wire for both sides.
 */

/**
 * @topic Who calls, from which block
 *
 * The host puts two things beside the input that the browser cannot be trusted with: the `caller`
 * — what the host vouches for about the person (their `id`, the `via` and `login` they are shown by,
 * what they `may` do on the site), null when nobody is vouched for — and the `block` the call came
 * from, read by the host off the page itself: `{ page, node, reference, settings, draft }`. The browser sends only the page and the
 * node; the host finds the block on the published page (in a draft's preview, for the site's
 * editors, in the draft) and refuses to invent one. An action trusts the block's settings and
 * validates the input.
 */

/**
 * @topic The site a call works for
 *
 * An action often works on a site through that site's own actions — an assistant reads pages and
 * edits drafts by calling them, as the person who asked. The host says which site that is and how to
 * call it: `SITE_TOKEN` (server side) gives the site's origin and a private request-bound `fetch` capability. For an action of the site's own palette, it is the site itself. The host retains the selected
 * credential and bounds every callback; an action cannot replace it or read a transferable key.
 */

/**
 * @topic Streaming actions
 *
 * An action that works for a while and has something to say along the way — a model's answer word
 * by word, a build's steps, an import's progress — answers with a STREAM of events rather than one
 * result. Its token is a `ServerActionStreamToken<TIn, TEvent>`; the server side extends
 * `ServerStreamAction` and sends events with `emit`; the browser side reads them with
 * {@link @mosetta/react/serverAction|useServerActionStream} (`ServerActionStreamClient.stream` outside React).
 * Who may call it and what it takes are decided as for any action, before the stream begins — a
 * refusal is the usual 4xx answer. On the wire it is `text/event-stream`: an event a `data:` frame
 * of JSON, the end an `end` frame, a failure along the way an `error` frame; a stream that stops
 * without its end frame was cut. When the reader goes away — the tab closed, the person pressed
 * Stop — the action's `signal` aborts: it stops working and spending.
 */

import type { IServerActionCacheConfig } from './cache';

// ---- module description contract ----
/**
 * Declarative host capabilities a server action may request on `@DiServerAction` / `@DiServerStreamAction`.
 *
 * Site resource capabilities:
 * - `'content.read'` — private site content store read grant (`ResourceStoreCapability`)
 * - `'content.write'` — page, draft, prefab, and project memory mutations
 * - `'media.read'` — site media library read access
 * - `'media.write'` — site media library upload, publish, and mutation access
 * - `'previews.share'` — preview link creation and sharing
 * - `'code.read'` — palette sources, builds, and release catalog read access
 * - `'code.manage'` — palette source editing, builds, and release management
 * - `'repositories.read'` — connected Git repository inspection
 * - `'database.read'` — read-only access to the palette's isolated SQLite database
 * - `'database.write'` — read/write access to the palette's isolated SQLite database
 * - `'actions.invoke'` — invoke server actions of other palettes on behalf of the caller
 * - `'admin.api'` — local administrative operations delegated for this action and caller
 *
 * Local isolate runtime capabilities:
 * - `'block.settings'` — read the calling block's settings (`IBlock`) from the page/draft via `x-mosetta-block-origin`
 * - `'secrets'` — read sealed palette secrets (`SECRETS_TOKEN`)
 *
 * Temporary compatibility alias (removed once all external palettes migrate):
 * - `'host.outbound'` — legacy delegated host/API callback pass
 */
export type TActionCapability
  = | 'content.read' | 'content.write' | 'media.read' | 'media.write' | 'previews.share'
    | 'code.read' | 'code.manage' | 'repositories.read' | 'database.read' | 'database.write'
    | 'actions.invoke' | 'admin.api' | 'block.settings' | 'secrets' | 'host.outbound';

export const ACTION_CAPABILITIES: readonly TActionCapability[] = [
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.read',
  'database.write',
  'actions.invoke',
  'admin.api',
  'block.settings',
  'secrets',
  'host.outbound',
] as const;

/** a permission operation declared by an action or endpoint for its palette's catalogue */
export interface IDescribedPermission {
  readonly name: string;
  readonly target: 'resource' | 'project';
  readonly title: string;
  readonly about: string;
}

/** an action as its module says it: what it does, what it takes, whether it offers itself as a tool */
export interface IDescribedAction {
  readonly name: string;
  /** a line on what it does — empty when its author said nothing */
  readonly description: string;
  /** what it takes, as JSON Schema */
  readonly input: Readonly<Record<string, unknown>>;
  /** Publish this action in the project's MCP catalog using its input schema and host grants. */
  readonly mcp?: { readonly name: string; readonly description: string; readonly readOnly?: boolean };
  readonly tool?: string;
  /** a tool that only reads — an assistant may call it without asking */
  readonly readOnly?: boolean;
  /** offered at an ADDRESS of the site: the route it suggests (its editors decide), when it names one */
  readonly address?: { readonly route?: string };
  /** it answers with a stream of events, not one result — not available at an address */
  readonly stream?: boolean;
  /** operation this action declares for its palette's permission catalogue (build-time catalog only) */
  readonly permission?: IDescribedPermission;
  /** required host capabilities declared by the action (`[]` = none needed; omitted only on legacy pre-capability manifests) */
  readonly capabilities?: readonly TActionCapability[];
  /** optional host capabilities declared by the action (degrades cleanly when withheld by policy) */
  readonly optionalCapabilities?: readonly TActionCapability[];
  /** data extension points this action provides (namespaced `<namespace>.<point>` identifiers) */
  readonly provides?: readonly string[];
  /** normalized declarative caching policy (`undefined` when `'none'` / uncached) */
  readonly cache?: IServerActionCacheConfig;
}

/** @internal Host batch endpoint path for querying data extension points. */
export const EXTENSION_POINT_PATH = '/api/server-action/extension-point';

/** Result entry from one provider action answering a data extension point query. */
export interface IExtensionPointItem<TData = unknown> {
  readonly palette: string;
  readonly action: string;
  readonly ok: boolean;
  readonly data?: TData;
  readonly error?: { readonly code: string; readonly message: string };
}

/** @internal Wire response envelope returned by `POST /api/server-action/extension-point`. */
export interface IExtensionPointResponse<TData = unknown> {
  readonly point: string;
  readonly results: readonly IExtensionPointItem<TData>[];
}

/** a handler as its module says it: what it does, the route it suggests, what an address of it sets */
export interface IDescribedHandler {
  readonly name: string;
  /** what its editors call it where they pick it — its name when it says none */
  readonly title?: string;
  readonly description: string;
  /** the route the handler suggests for its address (`/feed.xml`) — its editors decide */
  readonly route?: string;
  /** what an address pointed at it keeps in its settings, as JSON Schema */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** operation this handler declares for its palette's permission catalogue (build-time catalog only) */
  readonly permission?: IDescribedPermission;
}

/** a module's answer to the runner's question */
export interface IModuleDescription {
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
  /** unique operations declared across this module's actions and handlers */
  readonly permissions?: readonly IDescribedPermission[];
}

export {
  CALLER_TOKEN,
  BLOCK_TOKEN,
} from './hostContext';
/** @internal Host wire headers, cookies, and context codecs — not part of Author SDK. */
export {
  IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER,
  SESSION_COOKIE,
  DEV_SESSION_COOKIE,
  IDENTITY_COOKIE_PREFIX,
  BROWSER_SESSION_COOKIE,
  BLOCK_ORIGIN_HEADER,
  BLOCK_HEADER,
  DRAFT_ACCESS_HEADER,
  SERVICE_CALL_HEADER,
  BLOCK_GIVEN_HEADER,
  SITE_HEADER,
  ENDPOINT_HEADER,
  DESCRIBE_HEADER,
  WireCodec,
  HostContextCodec,
} from './hostContext';
export type { ICaller, IBlock, ISiteWord, ISiteCode, ISiteCodeOfCall, ISiteOfCall, IEndpointCall } from './hostContext';

export {
  EServerActionStart,
  ServerActionToken,
} from './serializers';
export type {
  IServerActionClientCache,
  IServerActionServerCache,
  IServerActionCacheConfig,
  TServerActionCache,
} from './cache';
/** @internal Action Cache-Control wire codecs — not part of Author SDK. */
export {
  MAX_ACTION_CACHE_TTL_SEC,
  formatClientActionCacheControl,
  parseClientActionCacheControl,
} from './cache';
/** @internal Host serialization and execution plumbing — not part of Author SDK. */
export {
  fullServerTileId,
  ClientSerializer,
  ServerSerializer,
  JsonClientSerializer,
  JsonServerSerializer,
  ServerActionExecutor,
  CLIENT_SERIALIZER_TOKEN,
  SERVER_ACTION_EXECUTOR_TOKEN,
  serverActionRoute,
} from './serializers';
export type {
  IServerActionRequest,
  IServerActionError,
  IServerActionResult,
  IContent,
  IExecuteServerActionOptions,
} from './serializers';

export {
  ServerActionStreamToken,
} from './streamProtocol';
/** @internal Wire SSE framing helpers — not part of Author SDK. */
export {
  STREAM_CONTENT_TYPE,
  streamEventFrame,
  STREAM_END_FRAME,
  streamErrorFrame,
  STREAM_BEAT_FRAME,
  ServerActionStreamReader,
} from './streamProtocol';
export type { IServerActionStreamEnd } from './streamProtocol';

/** @internal Host outbound caller fetch port — not part of Author SDK. */
export { CALLER_OUTBOUND_BINDING, CallerFetchError } from './callerFetch';
/** @internal */
export type { ICallerFetch } from './callerFetch';

/** @internal Private host service bindings — not part of Author SDK. */
export { PERSONAL_MEMORY_BINDING, PLATFORM_BINDING, CODE_IO_BINDING } from './privatePorts';

/** @internal Platform personal memory client — not part of Author SDK. */
export { PersonalMemoryClient, PersonalMemoryError, PERSONAL_MEMORY_TOKEN } from './personalMemory';
/** @internal */
export type { IPersonalMemory } from './personalMemory';

export { ServerActionError } from '../errors';
/** @internal */
export { ServerActionInvariantError } from '../errors';
/** @internal */
export type { IServerActionInvariantOptions } from '../errors';
