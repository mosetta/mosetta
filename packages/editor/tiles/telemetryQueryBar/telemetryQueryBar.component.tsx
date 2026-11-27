import { defineComponentSide, Link, markInternalTile, useDiOptional, useRoute, useSettings } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { appendQueryFilter, parseTelemetryQuery } from '@mosetta/telemetry/query';
import { FormEvent, useEffect, useMemo, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import {
  refreshTelemetry,
  telemetryPageHref,
  TTelemetrySection,
  TTelemetryWindow,
  useTelemetryQueryState,
  writeTelemetryUrlState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryQueryBarSettings {
  readonly activeTab?: TTelemetrySection;
  readonly showNav?: boolean;
  readonly placeholder?: string;
}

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
  const { q, windowKey } = useTelemetryQueryState();
  const [draft, setDraft] = useState(q);

  useEffect(() => {
    setDraft(q);
  }, [q]);

  const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry');
  const base = basePathOf(route?.pattern ?? null, pathname);
  const activeTab: TTelemetrySection = settings.activeTab
    ?? (pathname.endsWith('/events') ? 'events' : pathname.endsWith('/metrics') ? 'metrics' : 'pipeline');

  const parsed = useMemo(() => parseTelemetryQuery(draft), [draft]);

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

  const runQuery = (nextQuery: string, nextWindow: TTelemetryWindow = windowKey): void => {
    const check = parseTelemetryQuery(nextQuery);
    if (!check.ok) return;
    if (check.query.aggregate && activeTab !== 'metrics') {
      const target = telemetryPageHref(base, 'metrics', { q: nextQuery, windowKey: nextWindow }, scopeId);
      if (router?.active) void router.navigate(target);
      else if (typeof window !== 'undefined') window.location.assign(target);
      return;
    }
    writeTelemetryUrlState({ q: nextQuery, windowKey: nextWindow });
  };

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    runQuery(draft);
  };

  const navState = { q: draft.trim() || q, windowKey };

  return (
    <div className="tel-block tel-block--top"
         data-test-id="telemetry-query-bar">
      <div className="tel-head">
        <div>
          <h1 className="tel-title">Telemetry</h1>
          <p className="tel-subtitle">
            Filter events with one-line selectors and aggregate with pipes (|).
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
          <select className="tel-bar__select"
                  aria-label="Time range"
                  value={windowKey}
                  onChange={(e) => {
                    const nextWin = e.target.value as TTelemetryWindow;
                    writeTelemetryUrlState({ windowKey: nextWin });
                  }}>
            <option value="15m">Last 15m</option>
            <option value="1h">Last 1h</option>
            <option value="24h">Last 24h</option>
            <option value="7d">Last 7d</option>
            <option value="all">All</option>
          </select>
          <input className={`tel-bar__input${parsed.ok ? '' : ' tel-bar__input--invalid'}`}
                 aria-label="Telemetry query"
                 data-test-id="telemetry-query-input"
                 placeholder={settings.placeholder || 'level=error route=/product/* productId=sku-* duration>100ms | count by tile'}
                 value={draft}
                 onChange={(e) => setDraft(e.target.value)} />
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
        {!parsed.ok ? (
          <div className="tel-bar__error"
               data-test-id="telemetry-query-error">
            {`${parsed.error} (at char ${parsed.offset + 1})`}
          </div>
        ) : null}
        <div className="tel-bar__hints">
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
