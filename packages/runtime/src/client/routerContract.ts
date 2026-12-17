import { SingleDiToken } from '@mosetta/di';
import type { IBlueprint, IRouteMatch } from '@mosetta/core';
import { DOCUMENT_QUERY_PARAM, languageScheme, matchPattern, parsePattern } from '@mosetta/core/internal';
import type { IPageDocument } from './routerHost';

export interface INavigateOptions {
  /** replace the current history entry instead of adding one */
  readonly replace?: boolean;
  /** scroll to the top (or to the hash) once the page is in; default true */
  readonly scroll?: boolean;
  /**
   * SHALLOW: a new address of the SAME page — the route is re-read against the page's own pattern,
   * no document is fetched (tabs and widths living in the query). Refused (answers false) when
   * the address is not this page's.
   */
  readonly shallow?: boolean;
}

export interface IRouterSnapshot {
  /** a move is in flight */
  readonly pending: boolean;
  /** the address the router last moved to (or was born at) — path, search and hash */
  readonly href: string;
}

export interface IRouter {
  /** whether moves happen in place here at all */
  readonly active: boolean;
  /**
   * Move to an address. Resolves true when the router took the move (in place, or by starting a
   * full load itself when the document could not be used); false when it is not the router's —
   * another origin, an inert router — and the caller lets the browser go.
   */
  navigate(href: string, options?: INavigateOptions): Promise<boolean>;
  /** one step back in history */
  back(): void;
  snapshot(): IRouterSnapshot;
  /** the useSyncExternalStore contract */
  subscribe(listener: () => void): () => void;
  /** start listening to history; the returned function stops */
  attach(): () => void;
}

export const ROUTER_TOKEN = new SingleDiToken<IRouter>('@mosetta/runtime/router');

export interface IRouterState {
  readonly mosetta: { readonly seq: number; readonly pattern?: string };
}

export function isRouterState(state: unknown): state is IRouterState {
  return typeof state === 'object'
    && state !== null
    && 'mosetta' in state
    && typeof (state as IRouterState).mosetta === 'object';
}

export const addressOf = (url: URL): string => url.pathname + url.search + url.hash;

/**
 * The route the page would carry at this address — when the address is this page's (its own
 * pattern, in the same language); null when it is another page's. Params and the query come
 * from the address, the language scheme stays the server's word.
 */
export function rerouteOf(page: IBlueprint, url: URL): IRouteMatch | null {
  const route = page.route;
  // Entering or leaving a QA link needs the gate's document even on the same pattern.
  if (!route || (route.search?.__exp ?? null) !== url.searchParams.get('__exp')) return null;
  const languages = route.addressing;
  const read: { lang: string | undefined; path: string } = languages
    ? languageScheme(languages.scheme).read(url.pathname, languages)
    : { lang: undefined, path: url.pathname };
  if ((read.lang ?? languages?.defaultLanguage) !== (route.lang ?? languages?.defaultLanguage)) return null;
  const pattern = typeof route.pattern === 'string' ? route.pattern : page.pattern;
  if (typeof pattern !== 'string') return null;
  const target = new URL(url.href);
  target.pathname = read.path;
  let match: IRouteMatch | null;
  try {
    match = matchPattern(parsePattern(pattern), target);
  } catch {
    // fallback: an unparseable page pattern cannot match the target URL
    return null;
  }
  if (!match) return null;
  const search: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    if (key !== DOCUMENT_QUERY_PARAM) search[key] = value;
  });
  return { ...match, lang: route.lang, addressing: route.addressing, path: read.path, search };
}

/**
 * Whether two page documents can share the active browser realm without a full document reload.
 */
export function sameRealm(current: IPageDocument, next: IPageDocument): boolean {
  return current.reference === next.reference
    && (!current.hostBase || !next.hostBase || current.hostBase === next.hostBase)
    && JSON.stringify(current.settings?.versions ?? null) === JSON.stringify(next.settings?.versions ?? null);
}

const INERT_SNAPSHOT: IRouterSnapshot = { pending: false, href: '' };

/** Where moves do not happen in place: the server, a preview realm, a hosted mount. */
export class InertRouter implements IRouter {
  readonly active = false;

  navigate(): Promise<boolean> {
    return Promise.resolve(false);
  }

  back(): void {
    if (typeof history !== 'undefined') history.back();
  }

  snapshot(): IRouterSnapshot {
    return INERT_SNAPSHOT;
  }

  subscribe(): () => void {
    return () => undefined;
  }

  attach(): () => void {
    return () => undefined;
  }
}
