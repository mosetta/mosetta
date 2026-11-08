// The site's ADDRESSES (its public API): routes of the site its editors point at a HANDLER of a
// server module — kept, drafted and published like pages, in the same route space, so an address
// and a page never take one route. A page document that carries `endpoint` is an address: its root
// names the server module, `endpoint.handler` the handler, the root's `settings` what this address
// sets for it (as a block's settings are its placement's). The request comes to the handler whole
// and it answers with a Response of its own making: a webhook, a feed, an assistant's connector (MCP).
//
// The runner serves addresses from the roots file (roots.ts): every publish writes an address's
// route and what it points at there, so a request finds its address without reading the page.

export type TEndpointKind = 'handler';

/** what makes a page document an address */
export interface IEndpointSpec {
  readonly kind: TEndpointKind;
  /** the root module's handler it is pointed at */
  readonly handler: string;
}

/** an address as the runner serves it — what the roots file keeps of it */
export interface IEndpointEntry {
  readonly pattern: string;
  readonly kind: TEndpointKind;
  readonly module: string;
  readonly handler: string;
  /** the address's own settings, as published */
  readonly settings?: Readonly<Record<string, unknown>>;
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
  if (!spec || spec.kind !== 'handler' || typeof spec.handler !== 'string') return null;
  return { kind: 'handler', handler: spec.handler };
}

export const isEndpointDoc = (doc: unknown): boolean => {
  const spec = (doc as { endpoint?: unknown } | null)?.endpoint;
  return spec !== undefined && spec !== null;
};

const settingsOf = (node: { settings?: unknown } | null | undefined): Record<string, unknown> => {
  const settings = node?.settings;
  return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
};

/**
 * The address a published document is, as the runner serves it — null when the document is a
 * page, or an address that cannot be served (no handler of a server module, a route of the host's).
 */
export function endpointEntryOf(doc: unknown): IEndpointEntry | null {
  const spec = endpointSpecOf(doc);
  const page = doc as { pattern?: unknown; reference?: unknown; settings?: unknown } | null;
  if (!spec || typeof page?.pattern !== 'string' || !page.pattern.startsWith('/') || isReservedRoute(page.pattern)) return null;
  if (typeof page.reference !== 'string' || !SERVER_MODULE_RE.test(page.reference) || !HANDLER_RE.test(spec.handler)) return null;
  const settings = settingsOf(page);
  return { pattern: page.pattern, kind: 'handler', module: page.reference, handler: spec.handler, ...(Object.keys(settings).length ? { settings } : {}) };
}

/** an entry as read from the roots file — tolerant: anything malformed is none */
export function parseEndpointEntry(raw: unknown): IEndpointEntry | null {
  const e = raw as Partial<IEndpointEntry> | null;
  if (!e || typeof e.pattern !== 'string' || !e.pattern.startsWith('/') || e.kind !== 'handler') return null;
  if (typeof e.module !== 'string' || !SERVER_MODULE_RE.test(e.module) || typeof e.handler !== 'string' || !HANDLER_RE.test(e.handler)) return null;
  const settings = e.settings && typeof e.settings === 'object' && !Array.isArray(e.settings) ? { settings: e.settings } : {};
  return { pattern: e.pattern, kind: 'handler', module: e.module, handler: e.handler, ...settings };
}
