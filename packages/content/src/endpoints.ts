// The site's ADDRESSES (its public API): routes of the site its editors point at server code of a
// server module — kept, drafted and published like pages, in the same route space, so an address
// and a page never take one route. A page document that carries `endpoint` is an address; its root
// names the server module, and the endpoint what of it answers there:
//
//   handler — `endpoint.handler`: the request comes to it whole and it answers with a Response of
//             its own making (a webhook, a feed, an assistant's connector); the root's `settings` are
//             what this address sets for it, as a block's settings are its placement's;
//   action  — `endpoint.action`: the request comes to the action as a call at its own route (the
//             body its input; a GET's query, its input) — a JSON API at a route of the site's own.
//
// The runner serves addresses from the roots file (roots.ts): every publish writes an address's
// route and what it points at there, so a request finds its address without reading the page.

import { parseTileId } from '@mosetta/core/naming';

export type TEndpointKind = 'handler' | 'action';

/** what makes a page document an address: a handler of the root module, or one of its actions */
export type TEndpointSpec
  = | { readonly kind: 'handler'; readonly handler: string }
    | { readonly kind: 'action'; readonly action: string };

/** an address as the runner serves it — what the roots file keeps of it */
export interface IEndpointEntry {
  readonly pattern: string;
  readonly kind: TEndpointKind;
  readonly module: string;
  /** a handler address: the handler */
  readonly handler?: string;
  /** an action address: the action */
  readonly action?: string;
  /** the address's own settings, as published (a handler's) */
  readonly settings?: Readonly<Record<string, unknown>>;
}

/** routes no address may take: the host's own and the actions' */
export const RESERVED_ENDPOINT_PREFIXES: readonly string[] = ['/__mosetta__', '/api/server-action'];

const HANDLER_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

const isServerModule = (ref: unknown): ref is string => {
  if (typeof ref !== 'string') return false;
  const parsed = parseTileId(ref);
  return parsed !== null && parsed.facet === 'server' && parsed.version !== 'live';
};

/** whether a route belongs to the host (an address there would never be reached) */
export function isReservedRoute(pattern: string): boolean {
  const lower = pattern.toLowerCase();
  return RESERVED_ENDPOINT_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

/** the document's address, when it is one — null for a page */
export function endpointSpecOf(doc: unknown): TEndpointSpec | null {
  const spec = (doc as { endpoint?: { kind?: unknown; handler?: unknown; action?: unknown } } | null)?.endpoint;
  if (spec?.kind === 'handler' && typeof spec.handler === 'string') return { kind: 'handler', handler: spec.handler };
  if (spec?.kind === 'action' && typeof spec.action === 'string') return { kind: 'action', action: spec.action };
  return null;
}

/** what of the module answers at an address: the handler's or the action's name */
const nameOf = (spec: TEndpointSpec): string => (spec.kind === 'handler' ? spec.handler : spec.action);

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
  if (typeof page.reference !== 'string' || !isServerModule(page.reference) || !HANDLER_RE.test(nameOf(spec))) return null;
  if (spec.kind === 'action') return { pattern: page.pattern, kind: 'action', module: page.reference, action: spec.action };
  const settings = settingsOf(page);
  return { pattern: page.pattern, kind: 'handler', module: page.reference, handler: spec.handler, ...(Object.keys(settings).length ? { settings } : {}) };
}

/** an entry as read from the roots file — tolerant: anything malformed is none */
export function parseEndpointEntry(raw: unknown): IEndpointEntry | null {
  const e = raw as Partial<IEndpointEntry> | null;
  if (!e || typeof e.pattern !== 'string' || !e.pattern.startsWith('/') || !isServerModule(e.module)) return null;
  if (e.kind === 'action') return typeof e.action === 'string' && HANDLER_RE.test(e.action) ? { pattern: e.pattern, kind: 'action', module: e.module, action: e.action } : null;
  if (e.kind !== 'handler' || typeof e.handler !== 'string' || !HANDLER_RE.test(e.handler)) return null;
  const settings = e.settings && typeof e.settings === 'object' && !Array.isArray(e.settings) ? { settings: e.settings } : {};
  return { pattern: e.pattern, kind: 'handler', module: e.module, handler: e.handler, ...settings };
}
