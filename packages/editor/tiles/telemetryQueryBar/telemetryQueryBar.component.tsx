import { defineComponentSide, Link, markInternalTile, useDiOptional, useRoute, useSettings } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { appendQueryFilter, extractQueryTimeRange, parseTelemetryQuery, setQueryTimeRange } from '@mosetta/telemetry/query';
import { validateEventAttrs } from '@mosetta/telemetry/schema';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import { computeTelemetrySuggestions, isMidTokenDraft } from '../../src/telemetry/telemetryAutocomplete';
import {
  refreshTelemetry,
  telemetryPageHref,
  TTelemetrySection,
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

function TelemetryQueryBar() {
  const settings = useSettings<ITelemetryQueryBarSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q } = useTelemetryQueryState();
  const [draft, setDraft] = useState(q);
  const [catalog, setCatalog] = useState<IProjectTelemetryCatalog | null>(null);
  const [focused, setFocused] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraft(q);
  }, [q]);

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
          <div className="tel-bar__input-wrap">
            <input ref={inputRef}
                   className={`tel-bar__input${showSyntaxError ? ' tel-bar__input--invalid' : ''}`}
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
      </form>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryQueryBarSettings>({
  Component: TelemetryQueryBar,
  defaultSettings() {
    return { showNav: true };
  },
}));
