import { defineComponentSide, Link, markInternalTile, useDiOptional, useRoute, useSettings } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import {
  appendQueryFilter,
  describeQueryTimeWindow,
  extractQueryTimeRange,
  parseTelemetryQuery,
  pinQueryTimeRange,
  setQueryTimeRange,
} from '@mosetta/telemetry/query';
import { validateEventAttrs } from '@mosetta/telemetry/schema';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import { computeTelemetrySuggestions, isMidTokenDraft } from '../../src/telemetry/telemetryAutocomplete';
import {
  clearRecentQueries,
  IRecentTelemetryQuery,
  loadRecentQueries,
  recordRecentQuery,
  removeRecentQuery,
} from '../../src/telemetry/telemetryRecents';
import {
  refreshTelemetry,
  telemetryPageHref,
  TTelemetrySection,
  useTelemetryLoading,
  useTelemetryQueryState,
  writeTelemetryUrlState,
} from '../../src/telemetry/telemetryState';
import { telemetryQueryRunEvent } from './telemetryQueryBar.events';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryQueryBarSettings {
  readonly activeTab?: TTelemetrySection;
  readonly showNav?: boolean;
  readonly placeholder?: string;
}

const TIME_CHIPS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '30m', label: 'last=30m' },
  { value: '1h', label: 'last=1h' },
  { value: '24h', label: 'last=24h' },
  { value: '7d', label: 'last=7d' },
  { value: '30d', label: 'last=30d' },
  { value: 'all', label: 'last=all' },
];

const QUICK_SNIPPETS: ReadonlyArray<{ readonly label: string; readonly apply: (q: string) => string }> = [
  { label: 'level=error', apply: (q) => appendQueryFilter(q, 'level', 'error') },
  { label: 'event=ssr.*', apply: (q) => appendQueryFilter(q, 'event', 'ssr.*') },
  { label: 'route=/product/*', apply: (q) => appendQueryFilter(q, 'route', '/product/*') },
  { label: 'duration>100ms', apply: (q) => (q.trim() ? `${q.trim()} duration>100ms` : 'duration>100ms') },
  { label: '| count by route', apply: (q) => `${q.split('|')[0].trim()} | count by route`.trim() },
  { label: '| count by time(5m)', apply: (q) => `${q.split('|')[0].trim()} | count by time(5m)`.trim() },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatPeriodLabel(fromMs: number | undefined, toMs: number | undefined, isAll: boolean): string {
  if (isAll) return 'All time';
  if (fromMs === undefined && toMs === undefined) return 'Custom time';
  const start = fromMs !== undefined ? new Date(fromMs) : null;
  const end = toMs !== undefined ? new Date(toMs) : null;
  const fmtHm = (d: Date): string => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const fmtDayHm = (d: Date): string => `${MONTHS[d.getMonth()]} ${d.getDate()}, ${fmtHm(d)}`;
  if (start && end) {
    const sameDay = start.getFullYear() === end.getFullYear()
      && start.getMonth() === end.getMonth()
      && start.getDate() === end.getDate();
    return sameDay ? `${fmtHm(start)} – ${fmtHm(end)}` : `${fmtDayHm(start)} – ${fmtDayHm(end)}`;
  }
  if (start) return `≥ ${fmtDayHm(start)}`;
  return `≤ ${fmtDayHm(end!)}`;
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to legacy textarea copy
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function formatUsedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function TelemetryQueryBar() {
  const settings = useSettings<ITelemetryQueryBarSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, executedAtMs } = useTelemetryQueryState();
  const isLoading = useTelemetryLoading();
  const [draft, setDraft] = useState(q);
  const [catalog, setCatalog] = useState<IProjectTelemetryCatalog | null>(null);
  const [focused, setFocused] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [copied, setCopied] = useState(false);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [recents, setRecents] = useState<IRecentTelemetryQuery[]>(() => loadRecentQueries());
  const [recentsFilter, setRecentsFilter] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraft(q);
  }, [q]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!recentsOpen || typeof window === 'undefined') return undefined;
    setRecents(loadRecentQueries());
    const onKey = (ev: globalThis.KeyboardEvent): void => {
      if (ev.key === 'Escape') setRecentsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recentsOpen]);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    fetch(`${endpoint}/schema`, { credentials: 'include', signal: ctrl.signal })
      .then((res) => (res.ok ? (res.json() as Promise<IProjectTelemetryCatalog>) : null))
      .then((data) => {
        if (data) setCatalog(data);
      })
      .catch(() => {
        // Autocomplete gracefully falls back to built-in system fields.
      });
    return () => ctrl.abort();
  }, [endpoint]);

  const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry');
  const base = basePathOf(route?.pattern ?? null, pathname);
  const activeTab: TTelemetrySection = settings.activeTab
    ?? (pathname.endsWith('/events')
      ? 'events'
      : pathname.endsWith('/metrics')
        ? 'metrics'
        : pathname.endsWith('/catalog')
          ? 'catalog'
          : 'pipeline');

  const parsed = useMemo(() => parseTelemetryQuery(draft), [draft]);
  const suggestions = useMemo(
    () => (focused ? computeTelemetrySuggestions(draft, catalog, 50) : []),
    [focused, draft, catalog],
  );
  const activeTimeRange = useMemo(() => extractQueryTimeRange(draft) ?? '1h', [draft]);
  const periodInfo = useMemo(() => describeQueryTimeWindow(q, executedAtMs), [q, executedAtMs]);
  const periodLabel = useMemo(
    () => formatPeriodLabel(periodInfo.fromMs, periodInfo.toMs, periodInfo.isAll),
    [periodInfo],
  );

  // Pre-highlight the top suggestion whenever the user is mid-token (e.g. `ev`, `event=`, `last=`, `ts>=`)
  // and clear the highlight when a token is complete (empty or trailing space) so Enter submits.
  useEffect(() => {
    if (!focused || suggestions.length === 0) {
      setActiveIdx(-1);
      return;
    }
    const exactMatch = suggestions.some((s) => s.insert.trimEnd() === draft.trimEnd());
    setActiveIdx(isMidTokenDraft(draft) && !exactMatch ? 0 : -1);
  }, [draft, focused, suggestions]);

  useEffect(() => {
    if (activeIdx < 0 || !listRef.current) return;
    const el = listRef.current.children[activeIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx]);

  if (!endpoint) {
    return (
      <div className="tel-block tel-block--top"
           data-test-id="telemetry-unavailable">
        <h1 className="tel-title">Telemetry</h1>
        <p className="tel-subtitle">
          Telemetry is not enabled on this host. Configure TELEMETRY_INGEST_URL and TELEMETRY_INGEST_SECRET (or run mosetta dev) to inspect route traces and errors.
        </p>
      </div>
    );
  }

  const emitQueryRun = (hasPipe: boolean, timeRange: string): void => {
    const validated = validateEventAttrs(telemetryQueryRunEvent.schema, {
      tab: activeTab,
      timeRange,
      hasPipe,
    });
    void fetch(`${endpoint}/emit`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: telemetryQueryRunEvent.name,
        stage: telemetryQueryRunEvent.stage,
        kind: telemetryQueryRunEvent.kind,
        tileBrand: 'mosetta-editor',
        tileName: 'telemetryQueryBar',
        route: pathname,
        attrs: validated.attrs,
      }),
    }).catch(() => {
      // Best-effort editor telemetry must never disrupt query execution.
    });
  };

  const runQuery = (nextQuery: string): void => {
    const check = parseTelemetryQuery(nextQuery);
    if (!check.ok) return;
    setFocused(false);
    if (nextQuery.trim()) {
      setRecents(recordRecentQuery(nextQuery));
      emitQueryRun(Boolean(check.query.aggregate), extractQueryTimeRange(nextQuery) ?? '1h');
    }
    if (check.query.aggregate && activeTab !== 'metrics') {
      const target = telemetryPageHref(base, 'metrics', { q: nextQuery }, scopeId);
      if (router?.active) void router.navigate(target);
      else if (typeof window !== 'undefined') window.location.assign(target);
      return;
    }
    if (activeTab === 'catalog' && nextQuery.trim()) {
      const target = telemetryPageHref(base, 'events', { q: nextQuery }, scopeId);
      if (router?.active) void router.navigate(target);
      else if (typeof window !== 'undefined') window.location.assign(target);
      return;
    }
    writeTelemetryUrlState({ q: nextQuery });
  };

  const pinCurrentPeriod = (): void => {
    const toMs = periodInfo.toMs ?? executedAtMs;
    const fromMs = periodInfo.fromMs ?? (toMs - 14 * 86_400_000);
    const next = pinQueryTimeRange(draft, new Date(fromMs).toISOString(), new Date(toMs).toISOString());
    setDraft(next);
    runQuery(next);
  };

  const shareCurrentQuery = (): void => {
    if (typeof window === 'undefined') return;
    const queryToShare = parsed.ok ? (draft.trim() || q) : q;
    const rel = telemetryPageHref(base, activeTab, { q: queryToShare }, scopeId);
    const fullUrl = new URL(rel, window.location.origin).toString();
    void copyText(fullUrl).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  };

  const applySuggestion = (insert: string): void => {
    setDraft(insert);
    setFocused(true);
    inputRef.current?.focus();
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (!focused || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i < 0 ? 0 : (i + 1) % suggestions.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const target = suggestions[activeIdx >= 0 ? activeIdx : 0];
      if (target) applySuggestion(target.insert);
    } else if (e.key === 'Enter') {
      const idxToApply = activeIdx >= 0 ? activeIdx : (!parsed.ok ? 0 : -1);
      if (idxToApply >= 0 && suggestions[idxToApply]) {
        e.preventDefault();
        applySuggestion(suggestions[idxToApply].insert);
      }
    } else if (e.key === 'Escape') {
      setFocused(false);
    }
  };

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    runQuery(draft);
  };

  const navState = { q: draft.trim() || q };
  // Avoid flashing syntax error banners while actively completing an open dropdown (`event=`).
  const showSyntaxError = !parsed.ok && (!focused || suggestions.length === 0);

  return (
    <div className="tel-block tel-block--top"
         data-test-id="telemetry-query-bar">
      <div className="tel-head">
        <div>
          <h1 className="tel-title">Telemetry</h1>
          <p className="tel-subtitle">
            Filter events with one-line selectors, time ranges (last=24h, ts&gt;=-1h), and pipes (|).
          </p>
        </div>
        {settings.showNav !== false ? (
          <nav className="tel-nav"
               aria-label="Telemetry views">
            <Link className={`tel-nav__link${activeTab === 'pipeline' ? ' tel-nav__link--active' : ''}`}
                  data-test-id="telemetry-nav-pipeline"
                  href={telemetryPageHref(base, 'pipeline', navState, scopeId)}>
              Pipeline
            </Link>
            <Link className={`tel-nav__link${activeTab === 'events' ? ' tel-nav__link--active' : ''}`}
                  data-test-id="telemetry-nav-events"
                  href={telemetryPageHref(base, 'events', navState, scopeId)}>
              Events
            </Link>
            <Link className={`tel-nav__link${activeTab === 'metrics' ? ' tel-nav__link--active' : ''}`}
                  data-test-id="telemetry-nav-metrics"
                  href={telemetryPageHref(base, 'metrics', navState, scopeId)}>
              Metrics
            </Link>
            <Link className={`tel-nav__link${activeTab === 'catalog' ? ' tel-nav__link--active' : ''}`}
                  data-test-id="telemetry-nav-catalog"
                  href={telemetryPageHref(base, 'catalog', navState, scopeId)}>
              Catalog
            </Link>
            <button type="button"
                    className="tel-btn"
                    data-test-id="telemetry-refresh"
                    onClick={() => refreshTelemetry()}>
              Refresh
            </button>
          </nav>
        ) : null}
      </div>

      <form className="tel-bar"
            onSubmit={onSubmit}>
        <div className="tel-bar__row">
          <button type="button"
                  className={`tel-bar__period${periodInfo.isPinned ? ' tel-bar__period--pinned' : ''}`}
                  data-test-id="telemetry-query-period"
                  title={periodInfo.isPinned
                    ? 'Pinned exact UTC time range'
                    : 'Click to replace relative time with this exact pinned range'}
                  onClick={pinCurrentPeriod}>
            <span className="tel-bar__period-dot"
                  aria-hidden="true" />
            <span>{periodLabel}</span>
          </button>
          <div className="tel-bar__input-wrap">
            <input ref={inputRef}
                   className={`tel-bar__input${showSyntaxError ? ' tel-bar__input--invalid' : ''}${isLoading ? ' tel-bar__input--loading' : ''}`}
                   aria-label="Telemetry query"
                   autoComplete="off"
                   data-test-id="telemetry-query-input"
                   placeholder={settings.placeholder || 'last=1h level=error route=/product/* duration>100ms | count by tile'}
                   value={draft}
                   onFocus={() => setFocused(true)}
                   onBlur={() => setFocused(false)}
                   onKeyDown={onInputKeyDown}
                   onChange={(e) => {
                     setDraft(e.target.value);
                     setFocused(true);
                   }} />
            {isLoading ? (
              <span className="tel-spinner"
                    role="status"
                    aria-label="Running query"
                    data-test-id="telemetry-query-spinner" />
            ) : null}
            {focused && suggestions.length > 0 ? (
              <div ref={listRef}
                   className="tel-suggest"
                   role="listbox"
                   data-test-id="telemetry-query-suggestions">
                {suggestions.map((item, idx) => (
                  <button key={`${item.kind}:${item.label}`}
                          type="button"
                          role="option"
                          aria-selected={idx === activeIdx}
                          className={`tel-suggest__item${idx === activeIdx ? ' tel-suggest__item--active' : ''}`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applySuggestion(item.insert);
                          }}>
                    <span className="tel-mono">{item.label}</span>
                    {item.hint ? <span className="tel-suggest__hint">{item.hint}</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <button type="submit"
                  className="tel-btn tel-btn--active"
                  data-test-id="telemetry-query-run"
                  disabled={!parsed.ok}>
            Run
          </button>
          {draft ? (
            <button type="button"
                    className="tel-btn"
                    data-test-id="telemetry-query-clear"
                    onClick={() => {
                      setDraft('');
                      writeTelemetryUrlState({ q: '' });
                    }}>
              Clear
            </button>
          ) : null}
          <button type="button"
                  className={`tel-btn${copied ? ' tel-btn--copied' : ''}`}
                  data-test-id="telemetry-query-share"
                  title="Copy shareable link to this telemetry query"
                  onClick={shareCurrentQuery}>
            {copied ? 'Copied!' : 'Share'}
          </button>
        </div>
        {showSyntaxError ? (
          <div className="tel-bar__error"
               data-test-id="telemetry-query-error">
            {`${parsed.error} (at char ${parsed.offset + 1})`}
          </div>
        ) : null}
        <div className="tel-bar__hints">
          <span>Time:</span>
          {TIME_CHIPS.map((chip) => {
            const isActive = activeTimeRange === chip.value;
            return (
              <button key={chip.value}
                      type="button"
                      className={`tel-chip tel-chip--time${isActive ? ' tel-chip--time-active' : ''}`}
                      data-test-id={`telemetry-time-${chip.value}`}
                      onClick={() => {
                        const next = setQueryTimeRange(draft, chip.value);
                        setDraft(next);
                        runQuery(next);
                      }}>
                {chip.label}
              </button>
            );
          })}
          <span className="tel-bar__sep"
                aria-hidden="true">
            ·
          </span>
          <span>Try:</span>
          {QUICK_SNIPPETS.map((snippet) => (
            <button key={snippet.label}
                    type="button"
                    className="tel-chip"
                    onClick={() => {
                      const next = snippet.apply(draft);
                      setDraft(next);
                      runQuery(next);
                    }}>
              {snippet.label}
            </button>
          ))}
        </div>
        <div className="tel-bar__foot">
          <button type="button"
                  className="tel-btn tel-btn--sm"
                  data-test-id="telemetry-recents-open"
                  onClick={() => {
                    setRecentsFilter('');
                    setRecentsOpen(true);
                  }}>
            {recents.length > 0 ? `Recents (${recents.length})` : 'Recents'}
          </button>
        </div>
      </form>

      {recentsOpen ? (
        <div className="tel-modal-backdrop"
             data-test-id="telemetry-recents-modal"
             onClick={() => setRecentsOpen(false)}>
          <div className="tel-modal"
               role="dialog"
               aria-modal="true"
               aria-label="Recent telemetry queries"
               onClick={(e) => e.stopPropagation()}>
            <div className="tel-modal__head">
              <div>
                <h2 className="tel-modal__title">Recent Queries</h2>
                <div className="tel-card__meta">Stored locally in this browser (deduplicated, up to 30).</div>
              </div>
              <div className="tel-modal__head-actions">
                {recents.length > 0 ? (
                  <button type="button"
                          className="tel-btn tel-btn--sm"
                          data-test-id="telemetry-recents-clear"
                          onClick={() => setRecents(clearRecentQueries())}>
                    Clear all
                  </button>
                ) : null}
                <button type="button"
                        className="tel-btn tel-btn--sm"
                        aria-label="Close recent queries"
                        onClick={() => setRecentsOpen(false)}>
                  ×
                </button>
              </div>
            </div>

            {recents.length > 4 ? (
              <input className="tel-modal__search"
                     type="search"
                     aria-label="Filter recent queries"
                     placeholder="Filter recent queries…"
                     value={recentsFilter}
                     onChange={(e) => setRecentsFilter(e.target.value)} />
            ) : null}

            <div className="tel-modal__body">
              {(() => {
                const needle = recentsFilter.trim().toLowerCase();
                const visible = needle
                  ? recents.filter((r) => r.query.toLowerCase().includes(needle) || r.usedAt.toLowerCase().includes(needle))
                  : recents;
                if (visible.length === 0) {
                  return (
                    <div className="tel-empty">
                      {recents.length === 0
                        ? 'No recent queries yet. Run a query to save it here.'
                        : 'No recent queries match the filter.'}
                    </div>
                  );
                }
                return (
                  <table className="tel-table">
                    <thead>
                      <tr>
                        <th>Used at</th>
                        <th>Query</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((item) => (
                        <tr key={item.query}
                            className="tel-row"
                            onClick={() => {
                              setDraft(item.query);
                              setRecentsOpen(false);
                              runQuery(item.query);
                            }}>
                          <td className="tel-mono tel-recents__date"
                              title={item.usedAt}>
                            {formatUsedAt(item.usedAt)}
                          </td>
                          <td className="tel-mono tel-recents__query">{item.query}</td>
                          <td className="tel-recents__del">
                            <button type="button"
                                    className="tel-btn tel-btn--sm"
                                    aria-label={`Remove ${item.query}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setRecents(removeRecentQuery(item.query));
                                    }}>
                              ×
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryQueryBarSettings>({
  Component: TelemetryQueryBar,
  defaultSettings() {
    return { showNav: true };
  },
}));
