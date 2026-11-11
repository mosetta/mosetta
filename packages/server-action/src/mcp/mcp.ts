/**
 * @doc A site's MCP
 *
 * The Model Context Protocol spoken by an ordinary handler of a site's address
 * (`@mosetta/server-action/mcp`): `serveMcp(request, server)` answers the protocol — JSON-RPC in,
 * JSON out, every call standing alone, no stream and no session — for a server that lists its
 * tools and calls them. `siteActionTools(request, options)` is such a server whose tools are the
 * site's actions that offer themselves as tools; each is called with an ordinary request carrying
 * the caller's own key, so the action's `authorize` decides as for any call.
 * `remoteMcpTools(url, options)` forwards another MCP server's tools — the host's own for this
 * site — and `joinedMcpServers(name, servers)` serves several as one: the first to name a tool
 * serves it. A handler that wants other tools gives `serveMcp` a server of its own.
 */

/**
 * @topic Tool names
 *
 * A site's action is a tool whose id is `<palette>/<tile>.<action>` — stable through the
 * palette's releases — and whose name, as a client sees it, is that id in letters, digits, `_`
 * and `-`, or the name its `tool` says; so two palettes may each have a `send`. The host's tools
 * go by `host/<name>`. A client asking for a protocol revision not spoken here gets the newest; a
 * request without the caller's key is told to sign in first, with where the resource's metadata
 * is.
 */

// MCP for a handler: the Model Context Protocol spoken over HTTP POST by an ordinary handler of a
// site's address (`ServerEndpoint`). Two parts, either usable alone:
//
//   serveMcp(request, server)   — the protocol: JSON-RPC in, JSON out (no stream, no sessions —
//                                 every call stands alone); the server says its tools and calls them
//   siteActionTools(request, …) — a server whose tools are the site's ACTIONS that offer themselves
//                                 as tools (listed by the site at `GET /api/server-action/`), each
//                                 called with an ordinary `fetch` of the action carrying the caller's
//                                 own key: the action decides by its `authorize`, as for any call
//
//   remoteMcpTools(url, …)      — a server whose tools are another MCP server's (the host's own tools
//                                 for this site — previews, pictures of pages, code — where the host
//                                 declares them), each list and call forwarded with the caller's key
//   joinedMcpServers(…)         — several servers as one: the first to name a tool serves it
//
// A handler that wants other tools (its own code, another service) gives `serveMcp` a server of its
// own. Nothing here is the runner's: a site's MCP is a handler like any other.
import { serverActionRoute, siteOfRequest } from '../core/core';
import type { IDescribedAction, IDescribedHandler } from '../core/core';

/** the protocol revisions spoken here, newest first — a client asking for another gets the newest */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export interface IMcpTool {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  /** JSON Schema of the arguments — an object */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

/** a part of a tool's answer: words the model reads, or a picture it sees */
export type TMcpContent
  = | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

/** a tool's answer as the protocol carries it */
export interface IMcpToolResult {
  readonly content: readonly TMcpContent[];
  readonly isError?: boolean;
}

export interface IMcpServer {
  /** the name the assistant shows the connector by */
  readonly name: string;
  /** what the assistant is told about the server, once, at the handshake — read then, when it is to be found out */
  readonly instructions?: string | (() => Promise<string | undefined>);
  tools(): Promise<readonly IMcpTool[]>;
  /** whether a tool of this name is served — without listing every one, where the server can tell */
  has?(name: string): Promise<boolean>;
  call(name: string, args: Readonly<Record<string, unknown>>): Promise<IMcpToolResult>;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type TId = string | number | null;

interface IRpcAnswer {
  readonly jsonrpc: '2.0';
  readonly id: TId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

const failure = (id: TId, code: number, message: string): IRpcAnswer => ({ jsonrpc: '2.0', id, error: { code, message } });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const idOf = (value: unknown): TId | undefined => (typeof value === 'string' || typeof value === 'number' || value === null ? value : undefined);

/** a tool's answer of plain text */
export const textResult = (text: string, isError = false): IMcpToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

/** the answer to one message; null — nothing to answer (a notification, or a client's response) */
async function answer(message: unknown, server: IMcpServer): Promise<IRpcAnswer | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') return failure(isObject(message) ? idOf(message.id) ?? null : null, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
  if (typeof message.method !== 'string') return null;
  const id = idOf(message.id);
  if (id === undefined) return null;
  const params = isObject(message.params) ? message.params : {};
  switch (message.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const instructions = typeof server.instructions === 'function' ? await server.instructions().catch(() => undefined) : server.instructions;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.name, version: '1' },
          ...(instructions ? { instructions } : {}),
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: await server.tools() } };
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : null;
      const served = name !== null && (server.has ? await server.has(name) : (await server.tools()).some((t) => t.name === name));
      if (!served) return failure(id, INVALID_PARAMS, `no tool ${String(params.name)} here`);
      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        return { jsonrpc: '2.0', id, result: await server.call(name, args) };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: textResult(`${name} failed on the site's side: ${String((e as Error)?.message ?? e)}`, true) };
      }
    }
    default:
      return failure(id, METHOD_NOT_FOUND, `${message.method} is not spoken here`);
  }
}

/** an MCP request answered: JSON-RPC over POST, a JSON answer for each message, 202 for notifications */
export async function serveMcp(request: Request, server: IMcpServer): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'MCP is spoken here by POST' }, { allow: 'POST' });
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json(400, failure(null, PARSE_ERROR, 'the body is not JSON'));
  }
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => answer(m, server)))).filter((a): a is IRpcAnswer => a !== null);
    return answers.length ? json(200, answers) : new Response(null, { status: 202 });
  }
  const one = await answer(body, server);
  return one ? json(200, one) : new Response(null, { status: 202 });
}

/** where an assistant learns how to sign in for this address (RFC 9728 — the site's host serves it) */
export const resourceMetadataOf = (url: URL): string => `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;

/** the answer to an assistant nobody signed in for: 401, naming where to sign in */
export const signInFirst = (request: Request): Response => json(401, { error: 'sign in to use this address' }, {
  'www-authenticate': `Bearer resource_metadata="${resourceMetadataOf(new URL(request.url))}"`,
});

// ---- the site's actions as tools ------------------------------------------------------------

/** a module of the site with what it offers, as the site lists it (`GET /api/server-action/`) */
export interface IOfferingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
  readonly handlers: readonly IDescribedHandler[];
}

/** a module's palette and name, read off its full id: `_ns_shop_t_server_n_orders_v_1_2_0` */
export function moduleParts(module: string): { palette: string; name: string } {
  const parts = /^_ns_(.+?)_t_server_n_(.+?)_v_.+$/.exec(module);
  return parts ? { palette: parts[1], name: parts[2] } : { palette: '', name: module };
}

/** the id of a tool the HOST serves (not an action of a palette): `host/<name>` */
export const HOST_TOOL_PREFIX = 'host/';

/** a tool's id that stays through the palette's releases: `<palette>/<module>.<action>` */
export const toolIdOf = (module: string, action: string): string => {
  const { palette, name } = moduleParts(module);
  return `${palette}/${name}.${action}`;
};

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const toolNameOf = (wanted: string): string => {
  const cleaned = wanted.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return TOOL_NAME_RE.test(cleaned) ? cleaned : 'tool';
};

/** an action of the site served as a tool */
interface ISiteTool extends IMcpTool {
  readonly module: string;
  readonly action: string;
  /** the action takes no object: the tool's one argument `input` is what it takes */
  readonly wrapped: boolean;
}

/** the tools the site's modules offer — every one, or those `only` names (tool ids); each name once */
export function toolsOfOffers(modules: readonly IOfferingModule[], only?: readonly string[] | null): ISiteTool[] {
  const wanted = only?.length ? new Set(only) : null;
  const taken = new Set<string>();
  const tools: ISiteTool[] = [];
  for (const { module, actions } of modules) {
    for (const action of actions) {
      if (!action.tool || (wanted && !wanted.has(toolIdOf(module, action.name)))) continue;
      let name = toolNameOf(action.tool);
      for (let n = 2; taken.has(name); n++) name = toolNameOf(`${action.tool}_${n}`);
      taken.add(name);
      const wrapped = action.input.type !== 'object';
      tools.push({
        name,
        description: action.description || `${action.name} (${moduleParts(module).palette})`,
        inputSchema: wrapped ? { type: 'object', properties: { input: action.input }, required: ['input'] } : action.input,
        ...(action.readOnly ? { annotations: { readOnlyHint: true } } : {}),
        module,
        action: action.name,
        wrapped,
      });
    }
  }
  return tools;
}

/** an action's answer as a tool's result: its JSON for the model to read; a refusal or a failure said as one */
export async function resultOfAction(response: Response): Promise<IMcpToolResult> {
  const text = await response.text();
  if (response.ok) {
    let said: unknown;
    try {
      said = JSON.parse(text);
    } catch {
      return textResult(text);
    }
    // an action that answers `{ ok: false, … }` refused (a conflict, a check the change failed)
    return textResult(JSON.stringify(said, null, 2), isObject(said) && said.ok === false);
  }
  let said = text;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown; issues?: unknown } }).error;
    if (error) said = [error.code, error.message, error.issues ? JSON.stringify(error.issues) : null].filter(Boolean).join(': ');
  } catch { /* the text as it is */ }
  const why = response.status === 401 ? 'sign in first — ' : response.status === 403 ? 'this person may not — ' : '';
  return textResult(`${why}${said || `the action answered ${response.status}`}`, true);
}

export interface ISiteToolsOptions {
  readonly name: string;
  readonly instructions?: string;
  /** the tools to serve, by id (`<palette>/<module>.<action>`); none — every tool the site offers */
  readonly only?: readonly string[] | null;
  /** how the site is reached — the global `fetch` unless a host gives another way */
  readonly fetch?: typeof fetch;
}

/**
 * A server whose tools are the site's actions that offer themselves as tools: listed by the site
 * (`GET /api/server-action/` on the request's own origin), called with an ordinary `fetch` of the
 * action carrying the request's own `Authorization` — so an action answers the assistant exactly as
 * it would answer the person whose key it is.
 */
export function siteActionTools(request: Request, options: ISiteToolsOptions): IMcpServer {
  const doFetch = options.fetch ?? fetch.bind(globalThis);
  // the site the call works for, as the host said it — the request's own where it said none; the
  // caller's key there as the host gave it, else the key the request came with (a program's)
  const site = siteOfRequest(request, doFetch);
  const origin = site.origin;
  const authorization = site.authorization ?? request.headers.get('authorization');
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ ...(authorization ? { authorization } : {}), ...extra });
  let listed: Promise<ISiteTool[]> | null = null;
  const tools = (): Promise<ISiteTool[]> => (listed ??= (async () => {
    const res = await doFetch(`${origin}/api/server-action/`, { headers: headers({ accept: 'application/json' }) });
    if (!res.ok) throw new Error(`the site did not list its tools (${res.status})`);
    const { modules } = await res.json() as { modules?: IOfferingModule[] };
    return toolsOfOffers(modules ?? [], options.only);
  })());
  return {
    name: options.name,
    ...(options.instructions ? { instructions: options.instructions } : {}),
    tools: async () => (await tools()).map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) })),
    async call(name, args) {
      const tool = (await tools()).find((t) => t.name === name)!;
      const res = await doFetch(`${origin}${serverActionRoute(tool.module, tool.action)}`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(tool.wrapped ? args.input : args),
      });
      return resultOfAction(res);
    },
  };
}

// ---- another server's tools, and servers joined -------------------------------------------------

export interface IRemoteToolsOptions {
  readonly name: string;
  /** the caller's key, carried to the other server as it came */
  readonly authorization?: string | null;
  /** the tools served, by name; none — every one the other server lists */
  readonly only?: ReadonlySet<string> | null;
  readonly fetch?: typeof fetch;
}

/** a JSON-RPC call to another MCP server: its result, or the error it said */
async function rpc(url: string, method: string, params: Record<string, unknown>, options: IRemoteToolsOptions): Promise<unknown> {
  const doFetch = options.fetch ?? fetch.bind(globalThis);
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(options.authorization ? { authorization: options.authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const said = await res.json() as { result?: unknown; error?: { message?: string } };
  if (said.error) throw new Error(said.error.message ?? 'the other server refused');
  return said.result;
}

/**
 * A server whose tools are another MCP server's — the host's own tools for this site, where it
 * declares them: listed once, every call forwarded with the caller's own key, so the other server
 * decides who may do what. A server that cannot be reached serves no tools (the site's own still do).
 */
export function remoteMcpTools(url: string, options: IRemoteToolsOptions): IMcpServer {
  let listed: Promise<readonly IMcpTool[]> | null = null;
  const tools = (): Promise<readonly IMcpTool[]> => (listed ??= rpc(url, 'tools/list', {}, options)
    .then((result) => ((result as { tools?: IMcpTool[] } | null)?.tools ?? []).filter((t) => !options.only || options.only.has(t.name)))
    .catch(() => []));
  return {
    name: options.name,
    instructions: () => rpc(url, 'initialize', { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: options.name, version: '1' } }, options)
      .then((result) => (result as { instructions?: string } | null)?.instructions)
      .catch(() => undefined),
    tools,
    async call(name, args) {
      return await rpc(url, 'tools/call', { name, arguments: args }, options) as IMcpToolResult;
    },
  };
}

/**
 * Several servers as one connector: the tools of each, the first to name a tool serving it, and
 * what each tells the assistant, one after another — then `instructions`, the connector's own words.
 */
export function joinedMcpServers(name: string, servers: readonly IMcpServer[], instructions?: string): IMcpServer {
  // a call finds its server in order, asking no server after the one that serves it
  const serverOf = async (tool: string): Promise<IMcpServer | null> => {
    for (const server of servers) {
      if (server.has ? await server.has(tool) : (await server.tools()).some((t) => t.name === tool)) return server;
    }
    return null;
  };
  let joined: Promise<IMcpTool[]> | null = null;
  const all = () => (joined ??= (async () => {
    const lists = await Promise.all(servers.map((server) => server.tools()));
    const named = new Set<string>();
    return lists.flat().filter((tool) => !named.has(tool.name) && Boolean(named.add(tool.name)));
  })());
  return {
    name,
    async instructions() {
      const said = await Promise.all(servers.map((server) => (typeof server.instructions === 'function' ? server.instructions() : Promise.resolve(server.instructions))));
      const parts = [...said, instructions].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
      return parts.length ? parts.join('\n\n') : undefined;
    },
    tools: all,
    has: async (tool) => (await serverOf(tool)) !== null,
    async call(tool, args) {
      const server = await serverOf(tool);
      if (!server) return textResult(`no tool ${tool} here`, true);
      return server.call(tool, args);
    },
  };
}
