import { DiContainer, SingleDiToken } from '@distrojs/di';

/**
 * Window-level custom events, built in the realm they are dispatched to.
 *
 * Take this instead of reaching for `new CustomEvent(...)` directly. An Event constructed in one
 * realm is not an Event to a target in another — an iframe, a preview, jsdom under node — and the
 * failure surfaces as a TypeError inside `dispatchEvent`, far from the code that picked the
 * constructor. The rule is easy to state and easy to forget, so it lives here once: the event is
 * built by the very window it is sent to.
 *
 * The window is a constructor parameter, so a test hands over a fake one instead of patching
 * globals; left out, it is read from the environment at call time (a module may well be evaluated
 * on the server, where there is no window at all).
 */
export class DomEventBus {
  // `Window & typeof globalThis` and not a bare Window: the event CONSTRUCTORS live on the global
  // scope of that window, and they are the whole point of this class
  constructor(private readonly host?: Window & typeof globalThis) {}

  /** send `detail` to everyone listening for `type` on this window */
  emit<TDetail>(type: string, detail: TDetail): void {
    const target = this.target();
    target.dispatchEvent(new target.CustomEvent(type, { detail }));
  }

  /** listen for `type`; the returned callback stops listening */
  on<TDetail>(type: string, listener: (detail: TDetail) => void): () => void {
    const target = this.target();
    const handler = (event: Event): void => listener((event as CustomEvent<TDetail>).detail);
    target.addEventListener(type, handler);
    return () => target.removeEventListener(type, handler);
  }

  private target(): Window & typeof globalThis {
    return this.host ?? window;
  }
}

/** the ambient window's bus — for modules that have no reason to own one */
export const windowEvents = new DomEventBus();

// ---- the URL QUERY as a DI-resolvable tool ----------------------------------------------------

/**
 * READ AND WRITE the page URL's query parameters — the address-bar face of workbench state that
 * should survive a reload (e.g. which drafts are open in which canvas tabs). Writing goes through
 * history.replaceState: the address changes, nothing navigates, nothing lands in history.
 */
export abstract class QueryParams {
  abstract get(name: string): string | null;

  /** set (or, with null, remove) one parameter — the rest of the URL stays as it was */
  abstract set(name: string, value: string | null): void;
}

class LocationQueryParams extends QueryParams {
  constructor(private readonly host: Window & typeof globalThis) {
    super();
  }

  get(name: string): string | null {
    return new this.host.URLSearchParams(this.host.location.search).get(name);
  }

  set(name: string, value: string | null): void {
    const url = new this.host.URL(this.host.location.href);
    if (value === null) url.searchParams.delete(name);
    else url.searchParams.set(name, value);
    if (url.href !== this.host.location.href) this.host.history.replaceState(this.host.history.state, '', url.href);
  }
}

/** the ambient window's query, or null where there is no address bar (server renders) */
export function queryParamsOf(host?: Window & typeof globalThis): QueryParams | null {
  const target = host ?? (typeof window === 'undefined' ? null : window);
  return target ? new LocationQueryParams(target) : null;
}

export const QUERY_PARAMS_TOKEN = new SingleDiToken<QueryParams>('QUERY_PARAMS_TOKEN');

/**
 * The DI face: registered lazily by whoever asks first (the same pattern as the editing session),
 * resolvable by everyone after — and overridable by a test or an environment that registers its
 * own QueryParams before anyone ensures the ambient one. Null where there is no window.
 */
export function ensureQueryParams(di: DiContainer): QueryParams | null {
  if (di.hasByToken(QUERY_PARAMS_TOKEN)) return di.getByToken(QUERY_PARAMS_TOKEN);
  const params = queryParamsOf();
  if (params) di.registerValueOfToken(QUERY_PARAMS_TOKEN, params);
  return params;
}
