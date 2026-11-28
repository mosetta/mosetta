import { useEffect, useState } from 'react';
import { scopeHref } from '../../tiles/workbench/selectedScope';

export type TTelemetryWindow = '15m' | '1h' | '24h' | '7d' | 'all';
export type TTelemetrySection = 'pipeline' | 'events' | 'metrics' | 'catalog';

export const TELEMETRY_QUERY_PARAM = 'q';
export const TELEMETRY_WINDOW_PARAM = 'window';
const TELEMETRY_QUERY_EVENT = 'mosetta:telemetry-query';

const VALID_WINDOWS = new Set<TTelemetryWindow>(['15m', '1h', '24h', '7d', 'all']);

let refreshRev = 0;

export function windowFromIso(key: TTelemetryWindow): string | undefined {
  const now = Date.now();
  if (key === '15m') return new Date(now - 15 * 60_000).toISOString();
  if (key === '1h') return new Date(now - 60 * 60_000).toISOString();
  if (key === '24h') return new Date(now - 24 * 60 * 60_000).toISOString();
  if (key === '7d') return new Date(now - 7 * 24 * 60 * 60_000).toISOString();
  return undefined;
}

export function readTelemetryUrlState(): { readonly q: string; readonly windowKey: TTelemetryWindow; readonly rev: number } {
  if (typeof window === 'undefined') {
    return { q: '', windowKey: '1h', rev: refreshRev };
  }
  const params = new URLSearchParams(window.location.search);
  const rawWin = params.get(TELEMETRY_WINDOW_PARAM) as TTelemetryWindow | null;
  const windowKey: TTelemetryWindow = rawWin && VALID_WINDOWS.has(rawWin) ? rawWin : '1h';
  return {
    q: params.get(TELEMETRY_QUERY_PARAM) ?? '',
    windowKey,
    rev: refreshRev,
  };
}

function notifyTelemetryListeners(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new window.Event(TELEMETRY_QUERY_EVENT));
}

/** Update `?q=` and `?window=` in the current URL and notify sibling telemetry tiles on the same page. */
export function writeTelemetryUrlState(patch: { readonly q?: string; readonly windowKey?: TTelemetryWindow }): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (patch.q !== undefined) {
    const trimmed = patch.q.trim();
    if (trimmed) url.searchParams.set(TELEMETRY_QUERY_PARAM, trimmed);
    else url.searchParams.delete(TELEMETRY_QUERY_PARAM);
  }
  if (patch.windowKey !== undefined) {
    if (patch.windowKey === '1h') url.searchParams.delete(TELEMETRY_WINDOW_PARAM);
    else url.searchParams.set(TELEMETRY_WINDOW_PARAM, patch.windowKey);
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', next);
  refreshRev++;
  notifyTelemetryListeners();
}

/** Trigger an immediate reload across all telemetry tiles on the current page. */
export function refreshTelemetry(): void {
  refreshRev++;
  notifyTelemetryListeners();
}

/** Build a cross-page telemetry href preserving `?q=`, `?window=`, and `?scope=`. */
export function telemetryPageHref(
  base: string,
  section: TTelemetrySection,
  state: { readonly q: string; readonly windowKey: TTelemetryWindow },
  scopeId = 'common',
): string {
  const root = base === '/' ? '' : base;
  const suffix = section === 'pipeline' ? '' : `/${section}`;
  const params = new URLSearchParams();
  if (state.q.trim()) params.set(TELEMETRY_QUERY_PARAM, state.q.trim());
  if (state.windowKey !== '1h') params.set(TELEMETRY_WINDOW_PARAM, state.windowKey);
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
  readonly windowKey: TTelemetryWindow;
  readonly rev: number;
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
  const q = fixedQ || urlState.q;
  const windowKey = overrides?.window && VALID_WINDOWS.has(overrides.window) ? overrides.window : urlState.windowKey;
  return {
    q,
    windowKey,
    rev: urlState.rev,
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
