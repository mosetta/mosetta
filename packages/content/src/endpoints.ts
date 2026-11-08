// The site's ADDRESSES (its public API): routes of the site its editors point at server code — kept,
// drafted and published like pages, in the same route space, so an address and a page never take
// one route. A page document that carries `endpoint` is an address:
//
//   handler — its root names a server module, `endpoint.handler` one of the module's handlers:
//             the request comes to it whole and it answers with a Response of its own making
//             (a webhook, a feed, a protocol written by hand);
//   mcp     — the runner speaks MCP (an assistant's connector) at the route; the root's children
//             are its TOOLS, each an action of a server module of the site (`settings.action`),
//             called as the person the assistant signed in as.
//
// The runner serves addresses from the roots file (roots.ts): every publish writes an address's
// route and what it points at there, so a request finds its address without reading the page.
import type { IBlueprintNodeDoc } from './model';

/** the root reference of an address the runner answers itself (MCP): no module of the site's */
export const MCP_ENDPOINT_REFERENCE = 'mcp';

export type TEndpointKind = 'handler' | 'mcp';

/** what makes a page document an address */
export interface IEndpointSpec {
  readonly kind: TEndpointKind;
  /** a handler address: the root module's handler it is pointed at */
  readonly handler?: string;
}

/** an MCP address's own settings (its root's) */
export interface IMcpEndpointSettings {
  /** the name the server goes by in an assistant */
  readonly title?: string;
  /** what the assistant is told about the site and its tools */
  readonly instructions?: string;
  /** `optional` — a caller who did not sign in sees the tools too (each still decides by its `authorize`) */
  readonly signIn?: 'required' | 'optional';
}

/** a tool of an MCP address (a child node's settings) */
export interface IMcpToolSettings {
  /** the action of the node's module it calls */
  readonly action: string;
  /** the name it goes by in the assistant — the action's own word else */
  readonly name?: string;
  /** what the assistant is told it does — the action's own description else */
  readonly description?: string;
}

/** a tool as the runner serves it */
export interface IEndpointTool {
  /** the node's id on the address */
  readonly id: string;
  /** the server module the action is of */
  readonly module: string;
  readonly action: string;
  readonly name?: string;
  readonly description?: string;
}

/** an address as the runner serves it — what the roots file keeps of it */
export interface IEndpointEntry {
  readonly pattern: string;
  readonly kind: TEndpointKind;
  /** a handler address: its module and handler */
  readonly module?: string;
  readonly handler?: string;
  /** the address's own settings, as published */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** an MCP address: its tools */
  readonly tools?: readonly IEndpointTool[];
}

/** routes no address may take: the host's own and the actions' */
export const RESERVED_ENDPOINT_PREFIXES: readonly string[] = ['/__mosetta__', '/api/server-action'];

const HANDLER_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const SERVER_MODULE_RE = /^_ns_[A-Za-z0-9._-]+_t_server_n_[A-Za-z0-9._-]+_v_[A-Za-z0-9_]+$/;

/** whether a route belongs to the host (an address there would never be reached) */
export function isReservedRoute(pattern: string): boolean {
  const lower = pattern.toLowerCase();
  return RESERVED_ENDPOINT_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

/** the document's address, when it is one — null for a page */
export function endpointSpecOf(doc: unknown): IEndpointSpec | null {
  const spec = (doc as { endpoint?: { kind?: unknown; handler?: unknown } } | null)?.endpoint;
  if (!spec || (spec.kind !== 'handler' && spec.kind !== 'mcp')) return null;
  return { kind: spec.kind, ...(typeof spec.handler === 'string' ? { handler: spec.handler } : {}) };
}

export const isEndpointDoc = (doc: unknown): boolean => endpointSpecOf(doc) !== null;

const settingsOf = (node: { settings?: unknown } | null | undefined): Record<string, unknown> => {
  const settings = node?.settings;
  return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
};

/** a tool node of an MCP address as the runner serves it — null when it names no action of a server module */
export function toolOfNode(node: IBlueprintNodeDoc): IEndpointTool | null {
  const settings = settingsOf(node) as Partial<IMcpToolSettings>;
  if (!SERVER_MODULE_RE.test(node.reference) || typeof settings.action !== 'string' || !HANDLER_RE.test(settings.action)) return null;
  return {
    id: node.id,
    module: node.reference,
    action: settings.action,
    ...(typeof settings.name === 'string' && settings.name.trim() ? { name: settings.name.trim() } : {}),
    ...(typeof settings.description === 'string' && settings.description.trim() ? { description: settings.description.trim() } : {}),
  };
}

/**
 * The address a published document is, as the runner serves it — null when the document is a
 * page, or an address that cannot be served (a handler address naming no server module or handler).
 */
export function endpointEntryOf(doc: unknown): IEndpointEntry | null {
  const spec = endpointSpecOf(doc);
  const page = doc as { pattern?: unknown; reference?: unknown; settings?: unknown; children?: unknown } | null;
  if (!spec || typeof page?.pattern !== 'string' || !page.pattern.startsWith('/') || isReservedRoute(page.pattern)) return null;
  const settings = settingsOf(page);
  if (spec.kind === 'handler') {
    if (typeof page.reference !== 'string' || !SERVER_MODULE_RE.test(page.reference) || !spec.handler || !HANDLER_RE.test(spec.handler)) return null;
    return { pattern: page.pattern, kind: 'handler', module: page.reference, handler: spec.handler, ...(Object.keys(settings).length ? { settings } : {}) };
  }
  const children = Array.isArray(page.children) ? page.children as IBlueprintNodeDoc[] : [];
  const tools = children.map(toolOfNode).filter((tool): tool is IEndpointTool => tool !== null);
  return { pattern: page.pattern, kind: 'mcp', ...(Object.keys(settings).length ? { settings } : {}), tools };
}

/** an entry as read from the roots file — tolerant: anything malformed is none */
export function parseEndpointEntry(raw: unknown): IEndpointEntry | null {
  const e = raw as Partial<IEndpointEntry> | null;
  if (!e || typeof e.pattern !== 'string' || !e.pattern.startsWith('/') || (e.kind !== 'handler' && e.kind !== 'mcp')) return null;
  const settings = e.settings && typeof e.settings === 'object' && !Array.isArray(e.settings) ? { settings: e.settings } : {};
  if (e.kind === 'handler') {
    if (typeof e.module !== 'string' || !SERVER_MODULE_RE.test(e.module) || typeof e.handler !== 'string' || !HANDLER_RE.test(e.handler)) return null;
    return { pattern: e.pattern, kind: 'handler', module: e.module, handler: e.handler, ...settings };
  }
  const listed: unknown[] = Array.isArray(e.tools) ? e.tools : [];
  const tools = listed.filter((t): t is IEndpointTool => {
    const tool = t as Partial<IEndpointTool> | null;
    return typeof tool?.id === 'string' && typeof tool.module === 'string' && SERVER_MODULE_RE.test(tool.module)
      && typeof tool.action === 'string' && HANDLER_RE.test(tool.action);
  })
    .map((t) => ({
      id: t.id,
      module: t.module,
      action: t.action,
      ...(typeof t.name === 'string' ? { name: t.name } : {}),
      ...(typeof t.description === 'string' ? { description: t.description } : {}),
    }));
  return { pattern: e.pattern, kind: 'mcp', ...settings, tools };
}
