import { extractQueryTimeRange, setQueryTimeRange } from '@mosetta/telemetry/query';
import { useEffect, useState } from 'react';
import { scopeHref } from '../../tiles/workbench/selectedScope';

export type TTelemetryWindow = '15m' | '30m' | '1h' | '24h' | '7d' | '30d' | 'all';
export type TTelemetrySection = 'pipeline' | 'events' | 'metrics' | 'catalog';

export interface ITelemetryUrlSnapshot {
  readonly q: string;
  readonly rev: number;
  readonly executedAtMs: number;
}

export interface ITelemetryQueryState extends ITelemetryUrlSnapshot {
  readonly isFixed: boolean;
}

export interface ITelemetryPageHrefOptions {
  readonly base: string;
  readonly section: TTelemetrySection;
  readonly q: string;
  readonly scopeId?: string;
}

export interface ITelemetryNavigateOptions {
  readonly href: string;
  readonly router: { readonly active?: boolean; navigate(href: string): unknown } | null;
}

export const TELEMETRY_QUERY_PARAM = 'q';
const TELEMETRY_QUERY_EVENT = 'mosetta:telemetry-query';
const TELEMETRY_LOADING_EVENT = 'mosetta:telemetry-loading';

/**
 * Coordinates telemetry query URL state, refresh revisions, and shared in-flight loading status
 * across sibling telemetry workbench tiles.
 */
export class TelemetryStateStore {
  private refreshRev = 0;

  private executedAtMs = Date.now();

  private activeFetchCount = 0;

  /**
   * Default lower time bound (`now - 1h`) when a query does not declare its own `last=` or `ts` filter.
   * Returns `undefined` whenever the query already carries an explicit time range.
   */
  static defaultFromForQuery(q: string, nowMs = Date.now()): string | undefined {
    if (extractQueryTimeRange(q) !== null) return undefined;
    return new Date(nowMs - 60 * 60_000).toISOString();
  }

  defaultFromFor(q: string, nowMs = this.executedAtMs): string | undefined {
    return TelemetryStateStore.defaultFromForQuery(q, nowMs);
  }

  /** Build a cross-page telemetry href preserving `?q=` and `?scope=`. */
  static buildPageHref(options: ITelemetryPageHrefOptions): string {
    const { base, section, q, scopeId = 'common' } = options;
    const root = base === '/' ? '' : base;
    const suffix = section === 'pipeline' ? '' : `/${section}`;
    const params = new URLSearchParams();
    if (q.trim()) params.set(TELEMETRY_QUERY_PARAM, q.trim());
    const qs = params.toString();
    const raw = qs ? `${root}/telemetry${suffix}?${qs}` : `${root}/telemetry${suffix}`;
    return scopeHref(raw, scopeId);
  }

  /** Navigate via the active Mosetta client router when available, falling back to browser navigation. */
  static navigate(options: ITelemetryNavigateOptions): void {
    const { href, router } = options;
    if (router?.active) void router.navigate(href);
    else if (typeof window !== 'undefined') window.location.assign(href);
  }

  /** Parse error body returned by host telemetry routes (including 400 INVALID_QUERY). */
  static async readError(res: Response, fallback: string): Promise<string> {
    try {
      const body = (await res.json()) as { error?: { message?: string; offset?: number } };
      if (body?.error?.message) {
        return typeof body.error.offset === 'number'
          ? `${body.error.message} (at char ${body.error.offset + 1})`
          : body.error.message;
      }
    } catch {
      // fallback: response body is not JSON; fall back to HTTP status message.
    }
    return `${fallback} (${res.status})`;
  }

  readUrlState(): ITelemetryUrlSnapshot {
    if (typeof window === 'undefined') {
      return { q: '', rev: this.refreshRev, executedAtMs: this.executedAtMs };
    }
    const params = new URLSearchParams(window.location.search);
    return {
      q: params.get(TELEMETRY_QUERY_PARAM) ?? '',
      rev: this.refreshRev,
      executedAtMs: this.executedAtMs,
    };
  }

  isLoading(): boolean {
    return this.activeFetchCount > 0;
  }

  /** Track an in-flight telemetry fetch across sibling tiles; returns an idempotent finish callback. */
  beginFetch(): () => void {
    let finished = false;
    this.activeFetchCount += 1;
    this.notify(TELEMETRY_LOADING_EVENT);
    return () => {
      if (finished) return;
      finished = true;
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
      this.notify(TELEMETRY_LOADING_EVENT);
    };
  }

  /** Update `?q=` in the current URL and notify sibling telemetry tiles on the same page. */
  writeUrlState(patch: { readonly q?: string }): void {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (patch.q !== undefined) {
      const trimmed = patch.q.trim();
      if (trimmed) url.searchParams.set(TELEMETRY_QUERY_PARAM, trimmed);
      else url.searchParams.delete(TELEMETRY_QUERY_PARAM);
    }
    url.searchParams.delete('window');
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, '', next);
    this.executedAtMs = Date.now();
    this.refreshRev += 1;
    this.notify(TELEMETRY_QUERY_EVENT);
  }

  /** Trigger an immediate reload across all telemetry tiles on the current page. */
  refresh(): void {
    this.executedAtMs = Date.now();
    this.refreshRev += 1;
    this.notify(TELEMETRY_QUERY_EVENT);
  }

  private notify(eventName: string): void {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new window.Event(eventName));
  }
}

export const telemetryStateStore = new TelemetryStateStore();

/** True while any telemetry tile on the page is executing a query. */
export function useTelemetryLoading(): boolean {
  const [loading, setLoading] = useState(() => telemetryStateStore.isLoading());
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = (): void => setLoading(telemetryStateStore.isLoading());
    sync();
    window.addEventListener(TELEMETRY_LOADING_EVENT, sync);
    return () => window.removeEventListener(TELEMETRY_LOADING_EVENT, sync);
  }, []);
  return loading;
}

/** Subscribe a tile to either its fixed `settings.query` (dashboard mode) or the page's URL query state. */
export function useTelemetryQueryState(overrides?: {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
}): ITelemetryQueryState {
  const [urlState, setUrlState] = useState(() => telemetryStateStore.readUrlState());

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = (): void => setUrlState(telemetryStateStore.readUrlState());
    window.addEventListener(TELEMETRY_QUERY_EVENT, sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener(TELEMETRY_QUERY_EVENT, sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  const fixedQ = overrides?.query?.trim();
  let q = fixedQ || urlState.q;
  if (overrides?.window && extractQueryTimeRange(q) === null) {
    q = setQueryTimeRange(q, overrides.window);
  }
  return {
    q,
    rev: urlState.rev,
    executedAtMs: urlState.executedAtMs,
    isFixed: Boolean(fixedQ),
  };
}

/** @deprecated Use telemetryStateStore.defaultFromFor(q, nowMs) instead. */
export function defaultFromForQuery(q: string, nowMs?: number): string | undefined {
  return telemetryStateStore.defaultFromFor(q, nowMs);
}

/** @deprecated Use telemetryStateStore.readUrlState() instead. */
export function readTelemetryUrlState(): ITelemetryUrlSnapshot {
  return telemetryStateStore.readUrlState();
}

/** @deprecated Use telemetryStateStore.beginFetch() instead. */
export function beginTelemetryFetch(): () => void {
  return telemetryStateStore.beginFetch();
}

/** @deprecated Use telemetryStateStore.writeUrlState(patch) instead. */
export function writeTelemetryUrlState(patch: { readonly q?: string }): void {
  telemetryStateStore.writeUrlState(patch);
}

/** @deprecated Use telemetryStateStore.refresh() instead. */
export function refreshTelemetry(): void {
  telemetryStateStore.refresh();
}

/** @deprecated Use TelemetryStateStore.buildPageHref({ base, section, q, scopeId }) instead. */
export function telemetryPageHref(
  ...args: [base: string, section: TTelemetrySection, state: { readonly q: string }, scopeId?: string]
): string {
  const [base, section, state, scopeId] = args;
  return TelemetryStateStore.buildPageHref({ base, section, q: state.q, scopeId });
}

/** @deprecated Use TelemetryStateStore.readError(res, fallback) instead. */
export function readTelemetryError(res: Response, fallback: string): Promise<string> {
  return TelemetryStateStore.readError(res, fallback);
}
