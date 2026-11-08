// The site's ADDRESSES as the factory gate serves them (endpoints.ts of @mosetta/content): a request
// whose route is an address's goes to what the address points at — a module's handler, given the
// request whole, or the gate's own MCP, whose tools are actions of the site's modules called as the
// person the assistant signed in as. Pure functions over the published roots and two ports the gate
// gives (ask a module what it offers, call one of its actions); no module decides where a request goes.
import { endpointsOfRoots } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { IEndpointEntry, IEndpointTool, IMcpEndpointSettings } from '@mosetta/content/endpoints';
import type { IDescribedAction, IEndpointCall, IModuleDescription } from '@mosetta/server-action/core';
import { compareVersions } from '@mosetta/content/versions';
import { PatternRouter } from './Router';

/** an address a request came to: its name, what it is, the route's parameters as filled */
export interface IMatchedEndpoint {
  readonly name: string;
  readonly entry: IEndpointEntry;
  readonly params: Readonly<Record<string, string | readonly string[]>>;
}

const router = new PatternRouter();

/** the site's address at the request's route — the most specific one; null: none is there */
export function matchEndpoint(roots: IBlueprintManifest, url: URL): IMatchedEndpoint | null {
  const endpoints = endpointsOfRoots(roots);
  if (!endpoints.length) return null;
  const byName = new Map(endpoints.map((e) => [e.name, e.entry]));
  const resolved = router.resolve(endpoints.map(({ name, entry }) => ({ pattern: entry.pattern, name, rev: 1 })), url);
  if (!resolved) return null;
  const entry = byName.get(resolved.route.name)!;
  return { name: resolved.route.name, entry, params: resolved.match.params };
}

/** what a handler is told of the address its request came to */
export function endpointCallOf(matched: IMatchedEndpoint): IEndpointCall {
  return {
    address: matched.name,
    pattern: matched.entry.pattern,
    params: matched.params,
    handler: matched.entry.handler ?? '',
    settings: matched.entry.settings ?? {},
  };
}

const SERVER_MODULE_RE = /^(_ns_(.+?)_t_server_n_.+)_v_([A-Za-z0-9_]+)$/;

/**
 * TOOLS are always their latest (as a page's root is, versionAlignment.ts): a server module of an
 * INTERNAL palette (the editor's content module, whose actions are the content tools) is answered at
 * the newest version the site's private catalogs hold, whatever version an address was made with —
 * an update of the editor reaches every assistant's address at once. The site's own modules stay
 * as published: their release is their editors' to take.
 */
export function serverToolLeadOf(publicCatalog: Readonly<Record<string, unknown>>, privateIds: Iterable<string>): (module: string) => string {
  const internal = new Set<string>();
  for (const entity of Object.values(publicCatalog)) {
    const reference = (entity as { reference?: { type?: string; namespace?: string }; internal?: unknown } | null);
    if (reference?.reference?.type === 'distribution' && reference.internal === true && reference.reference.namespace) internal.add(reference.reference.namespace);
  }
  const latest = new Map<string, { version: string; id: string }>();
  for (const id of privateIds) {
    const match = SERVER_MODULE_RE.exec(id);
    if (!match || !internal.has(match[2])) continue;
    const at = latest.get(match[1]);
    if (!at || compareVersions(match[3].replace(/_/g, '.'), at.version) > 0) latest.set(match[1], { version: match[3].replace(/_/g, '.'), id });
  }
  return (module: string): string => {
    const match = SERVER_MODULE_RE.exec(module);
    return (match && latest.get(match[1])?.id) || module;
  };
}

/** the address with its tools' (and handler's) modules led by `lead` */
export function ledEndpoint(matched: IMatchedEndpoint, lead: (module: string) => string): IMatchedEndpoint {
  const { entry } = matched;
  return {
    ...matched,
    entry: {
      ...entry,
      ...(entry.module ? { module: lead(entry.module) } : {}),
      ...(entry.tools ? { tools: entry.tools.map((tool) => ({ ...tool, module: lead(tool.module) })) } : {}),
    },
  };
}

// ---- MCP ----------------------------------------------------------------------------------

/** the protocol revisions spoken here, newest first — a client asking for another gets the newest */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** what the gate gives an MCP address to work with */
export interface IMcpEndpointPorts {
  /** what a module of the site offers — null: it cannot say (unreadable, or built before modules could) */
  describe(module: string): Promise<IModuleDescription | null>;
  /** one of a module's actions called with this input, as the request's caller */
  call(module: string, action: string, input: unknown): Promise<Response>;
}

/** a tool of the address as an assistant sees it */
export interface IServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly node: IEndpointTool;
  /** the action takes no object: the tool's one argument `input` is what it takes */
  readonly wrapped: boolean;
}

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** a name an assistant accepts: letters, digits, `_` and `-`, at most 64 */
const toolNameOf = (wanted: string): string => {
  const cleaned = wanted.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return TOOL_NAME_RE.test(cleaned) ? cleaned : 'tool';
};

/** snake_case of an action's camelCase name — how assistants' tools are usually named */
const snakeOf = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/**
 * The address's tools: every tool node whose module says it holds the action — named by the node,
 * else by the action's own word for itself as a tool, else by its name; each name once.
 */
export async function toolsOf(entry: IEndpointEntry, describe: IMcpEndpointPorts['describe']): Promise<IServedTool[]> {
  const nodes = entry.tools ?? [];
  const modules = [...new Set(nodes.map((node) => node.module))];
  const described = new Map(await Promise.all(modules.map(async (module) => [module, await describe(module).catch(() => null)] as const)));
  const taken = new Set<string>();
  const tools: IServedTool[] = [];
  for (const node of nodes) {
    const action: IDescribedAction | undefined = described.get(node.module)?.actions.find((a) => a.name === node.action);
    if (!action) continue;
    let name = toolNameOf(node.name ?? action.tool ?? snakeOf(action.name));
    for (let n = 2; taken.has(name); n++) name = toolNameOf(`${node.name ?? action.tool ?? snakeOf(action.name)}_${n}`);
    taken.add(name);
    const wrapped = action.input.type !== 'object';
    tools.push({
      name,
      description: node.description ?? (action.description || `${action.name} (${node.module})`),
      inputSchema: wrapped ? { type: 'object', properties: { input: action.input }, required: ['input'] } : action.input,
      ...(action.readOnly ? { annotations: { readOnlyHint: true } } : {}),
      node,
      wrapped,
    });
  }
  return tools;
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

const textResult = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });

/** an action's answer as a tool's result: its JSON for the model to read, a refusal or a failure said as one */
async function resultOf(response: Response) {
  const text = await response.text();
  if (response.ok) {
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      return textResult(text);
    }
    // an action that answers `{ ok: false, … }` refused (a conflict, a check the change failed):
    // the assistant reads why, as the tool's error
    const refused = isObject(answer) && answer.ok === false;
    return textResult(JSON.stringify(answer, null, 2), refused);
  }
  let said = text;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown; issues?: unknown } }).error;
    if (error) said = [error.code, error.message, error.issues ? JSON.stringify(error.issues) : null].filter(Boolean).join(': ');
  } catch { /* the text as it is */ }
  const why = response.status === 401 ? 'sign in first — ' : response.status === 403 ? 'this person may not — ' : '';
  return textResult(`${why}${said || `the action answered ${response.status}`}`, true);
}

/** the answer to one message; null — nothing to answer (a notification, or a client's response) */
async function answer(message: unknown, entry: IEndpointEntry, site: string, ports: IMcpEndpointPorts, tools: () => Promise<IServedTool[]>): Promise<IRpcAnswer | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') return failure(isObject(message) ? idOf(message.id) ?? null : null, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
  if (typeof message.method !== 'string') return null;
  const id = idOf(message.id);
  if (id === undefined) return null;
  const params = isObject(message.params) ? message.params : {};
  const settings = (entry.settings ?? {}) as IMcpEndpointSettings;
  switch (message.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          // the name the assistant shows the connector by: the address's own, else the site's
          serverInfo: { name: settings.title?.trim() || site, version: '1' },
          ...(settings.instructions?.trim() ? { instructions: settings.instructions.trim() } : {}),
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: (await tools()).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          })),
        },
      };
    case 'tools/call': {
      const tool = (await tools()).find((t) => t.name === params.name);
      if (!tool) return failure(id, INVALID_PARAMS, `no tool ${String(params.name)} here`);
      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        const response = await ports.call(tool.node.module, tool.node.action, tool.wrapped ? args.input : args);
        return { jsonrpc: '2.0', id, result: await resultOf(response) };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: textResult(`${tool.name} failed on the site's side: ${(e as Error)?.message ?? e}`, true) };
      }
    }
    default:
      return failure(id, METHOD_NOT_FOUND, `${message.method} is not spoken here`);
  }
}

/** where an assistant learns how to sign in for this address (RFC 9728 — the host serves it) */
export const resourceMetadataOf = (url: URL): string => `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;

/**
 * An MCP address's answer: JSON-RPC over HTTP POST, a JSON answer for each message (no stream, no
 * sessions — every call stands alone). An address that needs its callers signed in (the default)
 * answers a caller nobody vouched for 401, naming where to sign in.
 */
export async function serveMcpEndpoint(request: Request, matched: IMatchedEndpoint, ports: IMcpEndpointPorts, signedIn: boolean): Promise<Response> {
  const url = new URL(request.url);
  const settings = (matched.entry.settings ?? {}) as IMcpEndpointSettings;
  if (!signedIn && settings.signIn !== 'optional') {
    return json(401, { error: 'sign in to use this address' }, { 'www-authenticate': `Bearer resource_metadata="${resourceMetadataOf(url)}"` });
  }
  if (request.method !== 'POST') return json(405, { error: 'MCP is spoken here by POST' }, { allow: 'POST' });
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json(400, failure(null, PARSE_ERROR, 'the body is not JSON'));
  }
  let listed: Promise<IServedTool[]> | null = null;
  const tools = (): Promise<IServedTool[]> => (listed ??= toolsOf(matched.entry, ports.describe));
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => answer(m, matched.entry, url.hostname, ports, tools)))).filter((a): a is IRpcAnswer => a !== null);
    return answers.length ? json(200, answers) : new Response(null, { status: 202 });
  }
  const one = await answer(body, matched.entry, url.hostname, ports, tools);
  return one ? json(200, one) : new Response(null, { status: 202 });
}
