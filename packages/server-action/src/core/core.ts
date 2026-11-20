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
 * is fetched again. A `customSerializer` replaces JSON on the wire for both sides.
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

import { SingleDiToken } from '@mosetta/di';
import type { ICallerFetch } from './callerFetch';

// @mosetta/server-action / core — the shared contract, imported by BOTH the client hook and the server
// module. Web-API native: serializers speak the platform `Request`/`Response`, never node
// `http.IncomingMessage` / `stream.Readable`.

// ---- execution environment ----
// Registered by the runtime that owns the tree: the app module in the browser, the (future) SSR renderer
// in the isolate. A container property, NOT React context — the hook branches on values, never on hooks.
export type ExecutionEnv = 'browser' | 'server';
export const EXECUTION_ENV_TOKEN = new SingleDiToken<ExecutionEnv>('EXECUTION_ENV_TOKEN');

// ---- who is calling ------------------------------------------------------------------------
//
// Who calls is said by the HOST — the trust boundary in front of the runner (a platform's Worker
// that verified a session, a dev server, a self-hosted gateway) — in one header it strips from every
// incoming request before setting its own. What it says is ITS words: a platform that signs people
// in and keeps project roles says `{ id, via, login, may }`, another host says what its
// model has. The framework passes them through to the action and never reads them; an action that
// cares injects CALLER_TOKEN, and every action's `authorize` gets them.
export const IDENTITY_HEADER = 'x-mosetta-identity';

// WHERE a platform's API is asked to publish: the target's name and its policy, set by the host
// once it checked the caller may publish there (and stripped from every incoming request, like the
// identity). The API's code reads the target from here, never from the body it was sent.
export const PUBLISH_TARGET_HEADER = 'x-mosetta-publish-target';

// The boundary's own CREDENTIAL: the session cookie the platform's Worker signs and reads. Code
// inside learns WHO through the identity header, never holds the key itself: the runner drops
// this cookie from every request it hands an isolate, and any Set-Cookie of it from an isolate's
// answer. Every other cookie is the project's own and passes both ways.
export const SESSION_COOKIE = 'mosetta-session';
/** The explicit local developer profile owns this HttpOnly credential too. */
export const DEV_SESSION_COOKIE = 'mosetta_dev_content';
/** Reserved host-only cookies owned by the trusted identity boundary. */
export const IDENTITY_COOKIE_PREFIX = '__Host-mosetta-';
export const BROWSER_SESSION_COOKIE = `${IDENTITY_COOKIE_PREFIX}session`;

/** what the host vouches for about the caller — the host's own words, unread by the framework */
export interface ICaller {
  readonly [claim: string]: unknown;
}

/** the header's JSON object as the caller, or null: absent, malformed, or not an object */
export function parseCaller(header: string | null | undefined): ICaller | null {
  if (!header) return null;
  try {
    const raw: unknown = JSON.parse(header);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as ICaller : null;
  } catch {
    return null;
  }
}

export const CALLER_TOKEN = new SingleDiToken<ICaller | null>('CALLER_TOKEN');

// THE CALLING BLOCK. A block's action may trust what the block is set to on its page — the
// working hours a booking form offers, the address a contact form writes to — only when the HOST
// read it from the published page, never when the browser sent it. The browser says WHERE the call
// comes from (BLOCK_ORIGIN_HEADER: `page=<name>&node=<id>`, `preview=<token>&node=<id>` in a draft's
// preview); the host finds that node on the page as published — the page's live revision, or the
// draft for a caller the host lets read drafts (DRAFT_ACCESS_HEADER) — and hands the action what it
// found (BLOCK_HEADER, stripped from every incoming request like the identity). A call from no page,
// or from a node the host cannot find, has no block.
export const BLOCK_ORIGIN_HEADER = 'x-mosetta-block-origin';
export const BLOCK_HEADER = 'x-mosetta-block';
// the host's word that this call may read the site's drafts (its editors may): set by the host,
// stripped from every incoming request
export const DRAFT_ACCESS_HEADER = 'x-mosetta-draft-access';
// A palette taken as a SERVICE runs its server at its publisher, while its blocks sit on the
// consumer's pages. The consumer's host asks its runner for the block alone (SERVICE_CALL_HEADER on
// the request: the runner reads the block and answers 204 with this header and the block in
// BLOCK_HEADER, running nothing), sends it on with the call, and the publisher's host hands it to
// its runner as BLOCK_GIVEN_HEADER: the action's block when it is a tile of the action's own palette
// and release. Both are the hosts' words, stripped from every incoming request.
export const SERVICE_CALL_HEADER = 'x-mosetta-service-call';
export const BLOCK_GIVEN_HEADER = 'x-mosetta-block-given';

/** the block an action was called from, as the host read it from the page */
export interface IBlock {
  /** the page's name (a draft's page for a draft) */
  readonly page: string;
  /** the node's id on the page (`<prefab node>/<inner>` inside a prefab) */
  readonly node: string;
  /** the node's tile — a tile of the action's own palette, not always the action's own tile */
  readonly reference: string;
  /** the node's settings as stored: translation references stay references */
  readonly settings: Readonly<Record<string, unknown>>;
  /** read from a draft (an editor's preview), not from the page as published */
  readonly draft: boolean;
}

export const BLOCK_TOKEN = new SingleDiToken<IBlock | null>('BLOCK_TOKEN');

/** where a call comes from, as the browser says it: the page's origin and the node */
export function blockOrigin(pageOrigin: string | null | undefined, node: string | null | undefined): string | null {
  return pageOrigin && node ? `${pageOrigin}&${new URLSearchParams({ node }).toString()}` : null;
}

const toBase64Url = (text: string): string => {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (value: string): string => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
};

/** the block as its header carries it: JSON, base64url — settings hold any language's words */
export const encodeBlock = (block: IBlock): string => toBase64Url(JSON.stringify(block));

/** the header's block, or null: absent or not one */
export function parseBlock(header: string | null | undefined): IBlock | null {
  if (!header) return null;
  try {
    const raw = JSON.parse(fromBase64Url(header)) as Partial<IBlock> | null;
    if (!raw || typeof raw.page !== 'string' || typeof raw.node !== 'string' || typeof raw.reference !== 'string') return null;
    const settings = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : {};
    return { page: raw.page, node: raw.node, reference: raw.reference, settings, draft: raw.draft === true };
  } catch {
    return null;
  }
}

/**
 * @topic The site a call works for
 *
 * An action often works on a site through that site's own actions — an assistant reads pages and
 * edits drafts by calling them, as the person who asked. The host says which site that is and how to
 * call it: `SITE_TOKEN` (server side) gives the site's origin and a private request-bound `fetch` capability. For an action of the site's own palette, it is the site itself. The host retains the selected
 * credential and bounds every callback; an action cannot replace it or read a transferable key.
 */

// The host names callback destinations; authority travels only through a private invocation port.
export const SITE_HEADER = 'x-mosetta-site';

/** The address route selected by the trusted host. */
export const ENDPOINT_HEADER = 'x-mosetta-endpoint';

export interface ISiteWord {
  readonly origin: string;
  readonly code?: ISiteCode;
}

/** Public routing metadata for the site's code. It carries no credential. */
export interface ISiteCode {
  readonly api: string;
  readonly palette: string;
}

export const encodeSite = (site: ISiteWord): string => toBase64Url(JSON.stringify(site));

function siteOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && value === url.origin ? url.origin : null;
  } catch {
    return null;
  }
}

/** Strict callback metadata. Replaced credential-bearing words are refused. */
export function parseSite(header: string | null | undefined): ISiteWord | null {
  if (!header) return null;
  try {
    const value: unknown = JSON.parse(fromBase64Url(header));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const origin = siteOrigin(raw.origin);
    if (!origin || Object.keys(raw).some((key) => !['origin', 'code'].includes(key))) return null;
    if (raw.code === undefined) return { origin };
    if (!raw.code || typeof raw.code !== 'object' || Array.isArray(raw.code)) return null;
    const code = raw.code as Record<string, unknown>;
    const api = siteOrigin(code.api);
    if (!api || typeof code.palette !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(code.palette)
      || Object.keys(code).some((key) => !['api', 'palette'].includes(key))) return null;
    return { origin, code: { api, palette: code.palette } };
  } catch {
    return null;
  }
}

export interface ISiteCodeOfCall extends ISiteCode {
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Destination-bound callback capabilities. No transferable access token is exposed. */
export interface ISiteOfCall {
  readonly origin: string;
  readonly code: ISiteCodeOfCall | null;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Each action receives this wrapper from its fresh request scope, never from module globals. */
export function siteOfRequest(request: Request, caller?: ICallerFetch | null): ISiteOfCall {
  const word = parseSite(request.headers.get(SITE_HEADER));
  const origin = word?.origin ?? new URL(request.url).origin;
  const send = (expected: string, path: string, init: RequestInit = {}) => {
    const url = new URL(path, expected);
    if (url.origin !== expected) throw new Error('A site callback must stay on its declared origin');
    const headers = new Headers(init.headers);
    if (headers.has('authorization') || headers.has('cookie')) throw new Error('A site callback cannot replace its caller credentials');
    for (const name of [IDENTITY_HEADER, SITE_HEADER, SERVICE_CALL_HEADER, BLOCK_GIVEN_HEADER, BLOCK_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER, 'x-mosetta-project-access']) headers.delete(name);
    const target = new Request(url, { ...init, headers, redirect: 'manual', signal: init.signal ? AbortSignal.any([request.signal, init.signal]) : request.signal,
      ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}) });
    return caller ? caller.fetch(target) : fetch(target);
  };
  return { origin, fetch: (path, init) => send(origin, path, init),
    code: word?.code ? { ...word.code, fetch: (path, init) => send(word.code!.api, path, init) } : null };
}

// ---- the site's ADDRESSES --------------------------------------------------------------------
//
// An ADDRESS is a route of the site its editors point at a module's HANDLER — `/hooks/stripe` at
// `payments.stripeHook`, `/feed.xml` at `blog.feed` — kept and published like a page. The runner
// matches the request to it and hands the module the request whole, with this header saying which
// address it came to (set by the runner only, stripped from every incoming request); the handler
// answers with a Response of its own making: status, headers, a stream.
/** which address a request came to, as the runner read it from the published site */
export interface IEndpointCall {
  /** the address's name — the page it is kept as */
  readonly address: string;
  /** the route it answers, as its editors wrote it */
  readonly pattern: string;
  /** the route's parameters as this request filled them */
  readonly params: Readonly<Record<string, string | readonly string[]>>;
  /** the module's handler it is pointed at */
  readonly handler: string;
  /** the address's own settings, as published */
  readonly settings: Readonly<Record<string, unknown>>;
}

export const encodeEndpoint = (call: IEndpointCall): string => toBase64Url(JSON.stringify(call));

/** the header's address, or null: absent or not one */
export function parseEndpoint(header: string | null | undefined): IEndpointCall | null {
  if (!header) return null;
  try {
    const raw = JSON.parse(fromBase64Url(header)) as Partial<IEndpointCall> | null;
    if (!raw || typeof raw.address !== 'string' || typeof raw.pattern !== 'string' || typeof raw.handler !== 'string') return null;
    const record = (value: unknown): Record<string, never> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, never> : {});
    return { address: raw.address, pattern: raw.pattern, handler: raw.handler, params: record(raw.params), settings: record(raw.settings) };
  } catch {
    return null;
  }
}

// What a module OFFERS: the runner asks it (this header, set by the runner only) and the module
// answers with its actions and handlers, said in words and input schemas — what the workbench shows
// in its palette, what an assistant's address lists as its tools.
export const DESCRIBE_HEADER = 'x-mosetta-describe';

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
  /** offered as a tool of the site's assistants: the name it goes by there */
  readonly tool?: string;
  /** a tool that only reads — an assistant may call it without asking */
  readonly readOnly?: boolean;
  /** offered at an ADDRESS of the site: the route it suggests (its editors decide), when it names one */
  readonly address?: { readonly route?: string };
  /** it answers with a stream of events, not one result — offered neither as a tool nor at an address */
  readonly stream?: boolean;
  /** operation this action declares for its palette's permission catalogue (build-time catalog only) */
  readonly permission?: IDescribedPermission;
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

// ---- canonical naming ----
// MUST agree with cli/runtime/naming.js (the build-side single source of truth for artifact ids) —
// the CLI runtime is plain dependency-free JS bundled into bootstrap, so the encoder is duplicated
// here for browser/isolate consumers and PINNED by a cross-check test (unify under the rebrand).
export const normalizeVersion = (v: string) => String(v).trim().replace(/[^a-zA-Z0-9]/g, '_');

/** canonical full-id of a SERVER module: _ns_<ns>_t_server_n_<name>_v_<normalized-version> */
export function fullServerTileId({ namespace, name, version }: {
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
}): string {
  return `_ns_${namespace}_t_server_n_${name}_v_${normalizeVersion(version)}`;
}

// ---- request / result shapes ----
export interface IServerActionRequest {
  /** canonical full-id of the target server module (direct file addressing) */
  readonly fullId: string;
  readonly actionName: string;
  readonly input: unknown;
  /** where the call comes from — the page and the node (blockOrigin) — absent outside a page */
  readonly origin?: string | null;
}

// The error shape ON THE WIRE — exactly what the isolate glue returns ({ error: { code, ... } });
// transport-level failures are mapped into the same shape by the client executor.
export interface IServerActionError {
  readonly code: string;
  /** The original private callback refusal after an action stream has already begun. */
  readonly status?: number;
  readonly message?: string;
  readonly issues?: unknown[];
}

export interface IServerActionResult<TOutput = unknown> {
  readonly requestHash: string;
  readonly output?: TOutput;
  readonly error?: IServerActionError;
}

export interface IContent<T> {
  readonly contentType: string;
  readonly serializerName: string;
  readonly content: T;
}

// ---- when the action fires (SPA uses START_FROM_CLIENT; SSR pre-compute is deferred) ----
export enum EServerActionStart {
  START_FROM_SERVER = 'START_FROM_SERVER',
  START_FROM_CLIENT = 'START_FROM_CLIENT',
  START_MANUAL = 'START_MANUAL',
}

// ---- serializers (Web-API; no node:stream / IncomingMessage) ----
export abstract class ClientSerializer {
  protected constructor(readonly serializerName: string) {}

  abstract serializeIntoRequestBody(objectContent: object): Promise<IContent<BodyInit>>;

  abstract parseFromString(content: IContent<string>): Promise<object>;

  abstract parseFromResponse(response: Response): Promise<object>;
}

export abstract class ServerSerializer {
  protected constructor(readonly serializerName: string) {}

  // Web-native: parse the platform Request (was node:http.IncomingMessage); serialize to a string (no stream).
  abstract parse(request: Request): Promise<object>;

  abstract serializeIntoString(body: object): Promise<IContent<string>>;
}

export class JsonClientSerializer extends ClientSerializer {
  constructor() {
    super('json');
  }

  serializeIntoRequestBody(objectContent: object): Promise<IContent<BodyInit>> {
    return Promise.resolve({
      content: JSON.stringify(objectContent),
      contentType: 'application/json',
      serializerName: this.serializerName,
    });
  }

  parseFromString(content: IContent<string>): Promise<object> {
    return Promise.resolve(JSON.parse(content.content) as object);
  }

  async parseFromResponse(response: Response): Promise<object> {
    return (await response.json()) as object;
  }
}

export class JsonServerSerializer extends ServerSerializer {
  constructor() {
    super('json');
  }

  async parse(request: Request): Promise<object> {
    return (await request.json()) as object;
  }

  serializeIntoString(body: object): Promise<IContent<string>> {
    return Promise.resolve({
      content: JSON.stringify(body),
      contentType: 'application/json',
      serializerName: this.serializerName,
    });
  }
}

// ---- token: the client/server contract carrier (input/output types + action name + optional serializer) ----
export class ServerActionToken<TIn extends {}, TOut> {
  readonly inputType!: TIn;

  readonly outputType!: TOut;

  readonly actionName: string;

  /**
   * Name of the SERVER module implementing this action. The client hook combines it with
   * the CALLING component's namespace+version (tokens live in the same distributive's Common file, so
   * those always match). Omitted → the calling component's own name (facet pair convention).
   */
  readonly serverModuleName?: string;

  /** cache tags this action's QUERY results are labeled with */
  readonly tags?: readonly string[];

  /** cache tags a successful MUTATION of this action invalidates */
  readonly invalidates?: readonly string[];

  readonly customSerializer?: ClientSerializer;

  constructor({
    actionName,
    serverModuleName,
    tags,
    invalidates,
    customSerializer,
  }: {
    readonly actionName: string;
    readonly serverModuleName?: string;
    readonly tags?: readonly string[];
    readonly invalidates?: readonly string[];
    readonly customSerializer?: ClientSerializer;
  }) {
    this.actionName = actionName;
    this.serverModuleName = serverModuleName;
    this.tags = tags;
    this.invalidates = invalidates;
    this.customSerializer = customSerializer;
  }
}

/**
 * @topic Streaming actions
 *
 * An action that works for a while and has something to say along the way — a model's answer word
 * by word, a build's steps, an import's progress — answers with a STREAM of events rather than one
 * result. Its token is a `ServerActionStreamToken<TIn, TEvent>`; the server side extends
 * `ServerStreamAction` and sends events with `emit`; the browser side reads them with
 * {@link @mosetta/react/serverAction|useServerActionStream} (`streamServerAction` outside React).
 * Who may call it and what it takes are decided as for any action, before the stream begins — a
 * refusal is the usual 4xx answer. On the wire it is `text/event-stream`: an event a `data:` frame
 * of JSON, the end an `end` frame, a failure along the way an `error` frame; a stream that stops
 * without its end frame was cut. When the reader goes away — the tab closed, the person pressed
 * Stop — the action's `signal` aborts: it stops working and spending.
 */

/** the contract of an action that answers with a stream of events — shared by both sides, as a ServerActionToken */
export class ServerActionStreamToken<TIn extends {}, TEvent> {
  readonly inputType!: TIn;

  readonly eventType!: TEvent;

  readonly actionName: string;

  /** the server tile implementing it — the calling block's own tile when left out (as ServerActionToken) */
  readonly serverModuleName?: string;

  /** cache tags made stale when a stream ends — it may have changed what queries show, even when cut */
  readonly invalidates?: readonly string[];

  constructor({ actionName, serverModuleName, invalidates }: {
    readonly actionName: string;
    readonly serverModuleName?: string;
    readonly invalidates?: readonly string[];
  }) {
    this.actionName = actionName;
    this.serverModuleName = serverModuleName;
    this.invalidates = invalidates;
  }
}

export const STREAM_CONTENT_TYPE = 'text/event-stream';

/** one event of a stream, as a frame */
export const streamEventFrame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
/** the frame a stream ends with when the action finished */
export const STREAM_END_FRAME = 'event: end\ndata: {}\n\n';
/** the frame a stream ends with when the action failed along the way */
export const streamErrorFrame = (error: IServerActionError): string => `event: error\ndata: ${JSON.stringify(error)}\n\n`;
/** a frame of nothing, sent while the action is quiet: a connection with no bytes for long is closed on the way */
export const STREAM_BEAT_FRAME = ': beat\n\n';

/** how a stream ended, as its reader saw it: `{}` — the action finished */
export interface IServerActionStreamEnd {
  /** refused before it began, failed along the way, or cut */
  readonly error?: IServerActionError;
  /** the reader stopped it */
  readonly stopped?: boolean;
}

/**
 * An action's stream read to its end: every event to `onEvent` as it comes. Never rejects with what
 * the stream said or how it broke — that is the answer; a throw of `onEvent` cancels the stream and
 * is thrown. `signal` — the reader stopping it: `{ stopped: true }`.
 */
export async function readServerActionStream<TEvent>(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: TEvent) => void,
  signal?: AbortSignal,
): Promise<IServerActionStreamEnd> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  const stopped = (): IServerActionStreamEnd => {
    reader.cancel().catch(() => undefined);
    return { stopped: true };
  };
  /** a frame read: the end it says, or null — an event or nothing, read on */
  const frame = (raw: string): IServerActionStreamEnd | null => {
    let name = 'message';
    const data: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') name = value;
      else if (field === 'data') data.push(value);
    }
    if (name === 'end') return {};
    if (name === 'error') {
      let error: IServerActionError = { code: 'SERVER_ACTION_FAILED' };
      try {
        const said = JSON.parse(data.join('\n')) as Partial<IServerActionError>;
        if (typeof said.code === 'string') error = { code: said.code, ...(typeof said.message === 'string' ? { message: said.message } : {}),
          ...(typeof said.status === 'number' && Number.isInteger(said.status) && said.status >= 400 && said.status <= 599 ? { status: said.status } : {}) };
      } catch {
        // a broken error frame is still a failure
      }
      return { error };
    }
    if (!data.length) return null;
    onEvent(JSON.parse(data.join('\n')) as TEvent);
    return null;
  };
  try {
    for (;;) {
      if (signal?.aborted) return stopped();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (signal?.aborted) return stopped();
        return { error: { code: 'SERVER_ACTION_STREAM_CUT', message: String((e as Error)?.message ?? e) } };
      }
      if (chunk.done) {
        buffered += decoder.decode();
        const last = buffered.trim() ? frame(buffered.replace(/\r\n?/g, '\n')) : null;
        return last ?? { error: { code: 'SERVER_ACTION_STREAM_CUT', message: 'the stream stopped before its end' } };
      }
      buffered = (buffered + decoder.decode(chunk.value, { stream: true })).replace(/\r\n?/g, '\n');
      let at: number;
      while ((at = buffered.indexOf('\n\n')) >= 0) {
        const raw = buffered.slice(0, at);
        buffered = buffered.slice(at + 2);
        const end = frame(raw);
        if (end) {
          reader.cancel().catch(() => undefined);
          return end;
        }
      }
    }
  } catch (e) {
    // onEvent threw (or an event was not JSON): nobody reads on
    reader.cancel().catch(() => undefined);
    throw e;
  }
}

// ---- client-side transport abstraction + DI tokens ----
export interface IExecuteServerActionOptions {
  readonly request: IServerActionRequest;
  readonly requestHash: string;
  readonly customSerializer?: ClientSerializer;
  /** cancellation (queries only — a sent mutation must land: the server write already happened) */
  readonly signal?: AbortSignal;
}

// Contract: NEVER rejects with transport/HTTP failures (those fold into result.error) — the ONLY
// rejection is an abort of `signal`, and aborts are always initiated by the caller (ServerDataManager),
// which swallows them.
export abstract class ServerActionExecutor {
  abstract executeServerAction<TOutput>(
    options: IExecuteServerActionOptions,
  ): Promise<IServerActionResult<TOutput>>;
}

export const CLIENT_SERIALIZER_TOKEN = new SingleDiToken<ClientSerializer>('CLIENT_SERIALIZER_TOKEN');

export const SERVER_ACTION_EXECUTOR_TOKEN = new SingleDiToken<ServerActionExecutor>('SERVER_ACTION_EXECUTOR_TOKEN');

// ---- route: /api/server-action/<server-module-full-id>/<actionName> ----
// The full-id already encodes namespace/type/version, so no separate segments and direct file addressing
// in the private provider (private/modules/<full-id>/). LEADING slash: the route must be origin-absolute
// (a relative one breaks on any nested browser path — an actual legacy bug).
export function serverActionRoute(fullId: string, actionName: string): string {
  return `/${['api', 'server-action', fullId, actionName].join('/')}`;
}
export { CALLER_OUTBOUND_BINDING, CallerFetchError } from './callerFetch';
export type { ICallerFetch } from './callerFetch';

export { PERSONAL_MEMORY_BINDING, PLATFORM_BINDING, CODE_IO_BINDING } from './privatePorts';

export { PersonalMemoryClient, PersonalMemoryError, PERSONAL_MEMORY_TOKEN } from './personalMemory';
export type { IPersonalMemory } from './personalMemory';
