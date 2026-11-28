import { extractQueryTimeRange, setQueryTimeRange } from '@mosetta/telemetry/query';
import { useEffect, useState } from 'react';
import { scopeHref } from '../../tiles/workbench/selectedScope';

export type TTelemetryWindow = '15m' | '30m' | '1h' | '24h' | '7d' | '30d' | 'all';
export type TTelemetrySection = 'pipeline' | 'events' | 'metrics' | 'catalog';

export const TELEMETRY_QUERY_PARAM = 'q';
const TELEMETRY_QUERY_EVENT = 'mosetta:telemetry-query';
const TELEMETRY_LOADING_EVENT = 'mosetta:telemetry-loading';

let refreshRev = 0;
let executedAtMs = Date.now();
let activeFetchCount = 0;

/**
 * Default lower time bound (`now - 1h`) when a query does not declare its own `last=` or `ts` filter.
 * Returns `undefined` whenever the query already carries an explicit time range (so the server resolves it from `q`).
 */
export function defaultFromForQuery(q: string, nowMs = executedAtMs): string | undefined {
  if (extractQueryTimeRange(q) !== null) return undefined;
  return new Date(nowMs - 60 * 60_000).toISOString();
}

export function readTelemetryUrlState(): { readonly q: string; readonly rev: number; readonly executedAtMs: number } {
  if (typeof window === 'undefined') {
    return { q: '', rev: refreshRev, executedAtMs };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    q: params.get(TELEMETRY_QUERY_PARAM) ?? '',
    rev: refreshRev,
    executedAtMs,
  };
}

function notifyTelemetryListeners(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new window.Event(TELEMETRY_QUERY_EVENT));
}

function notifyLoadingListeners(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new window.Event(TELEMETRY_LOADING_EVENT));
}

/** Track an in-flight telemetry fetch across sibling tiles; returns an idempotent finish callback. */
export function beginTelemetryFetch(): () => void {
  let finished = false;
  activeFetchCount += 1;
  notifyLoadingListeners();
  return () => {
    if (finished) return;
    finished = true;
    activeFetchCount = Math.max(0, activeFetchCount - 1);
    notifyLoadingListeners();
  };
}

/** True while any telemetry tile on the page is executing a query. */
export function useTelemetryLoading(): boolean {
  const [loading, setLoading] = useState(() => activeFetchCount > 0);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = (): void => setLoading(activeFetchCount > 0);
    sync();
    window.addEventListener(TELEMETRY_LOADING_EVENT, sync);
    return () => window.removeEventListener(TELEMETRY_LOADING_EVENT, sync);
  }, []);
  return loading;
}

/** Update `?q=` in the current URL and notify sibling telemetry tiles on the same page. */
export function writeTelemetryUrlState(patch: { readonly q?: string }): void {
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
  executedAtMs = Date.now();
  refreshRev++;
  notifyTelemetryListeners();
}

/** Trigger an immediate reload across all telemetry tiles on the current page. */
export function refreshTelemetry(): void {
  executedAtMs = Date.now();
  refreshRev++;
  notifyTelemetryListeners();
}

/** Build a cross-page telemetry href preserving `?q=` and `?scope=`. */
export function telemetryPageHref(
  base: string,
  section: TTelemetrySection,
  state: { readonly q: string },
  scopeId = 'common',
): string {
  const root = base === '/' ? '' : base;
  const suffix = section === 'pipeline' ? '' : `/${section}`;
  const params = new URLSearchParams();
  if (state.q.trim()) params.set(TELEMETRY_QUERY_PARAM, state.q.trim());
  const qs = params.toString();
  const raw = qs ? `${root}/telemetry${suffix}?${qs}` : `${root}/telemetry${suffix}`;
  return scopeHref(raw, scopeId);
}

/** Subscribe a tile to either its fixed `settings.query` (dashboard mode) or the page's URL query state. */
export function useTelemetryQueryState(overrides?: {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
}): {
  readonly q: string;
  readonly rev: number;
  readonly executedAtMs: number;
  readonly isFixed: boolean;
} {
  const [urlState, setUrlState] = useState(readTelemetryUrlState);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = (): void => setUrlState(readTelemetryUrlState());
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

/** Parse error body returned by host telemetry routes (including 400 INVALID_QUERY). */
export async function readTelemetryError(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json() as { error?: { message?: string; offset?: number } };
    if (body?.error?.message) {
      return typeof body.error.offset === 'number'
        ? `${body.error.message} (at char ${body.error.offset + 1})`
        : body.error.message;
    }
  } catch {
    // non-json error body
  }
  return `${fallback} (${res.status})`;
}
