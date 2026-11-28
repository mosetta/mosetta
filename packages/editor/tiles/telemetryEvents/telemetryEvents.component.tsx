import { defineComponentSide, markInternalTile, useSettings } from '@mosetta/react';
import type { ITelemetryEvent, ITelemetryQueryResult } from '@mosetta/telemetry';
import { appendQueryFilter } from '@mosetta/telemetry/query';
import { useEffect, useRef, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import {
  beginTelemetryFetch,
  defaultFromForQuery,
  readTelemetryError,
  TTelemetryWindow,
  useTelemetryQueryState,
  writeTelemetryUrlState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryEventsSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
  readonly limit?: number;
  readonly showLiveTail?: boolean;
}

function shortTime(iso: string): string {
  const t = iso.indexOf('T');
  if (t < 0) return iso;
  return iso.slice(t + 1, t + 13);
}

function TelemetryEvents() {
  const settings = useSettings<ITelemetryEventsSettings>();
  const endpoint = useHostCapability('telemetry');
  const { q, rev, isFixed } = useTelemetryQueryState({ query: settings.query, window: settings.window });
  const limit = settings.limit && settings.limit > 0 ? Math.min(500, settings.limit) : 150;

  const [result, setResult] = useState<ITelemetryQueryResult>({ events: [], total: 0, hasMore: false });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    const done = beginTelemetryFetch();
    const params = new URLSearchParams();
    const from = defaultFromForQuery(q);
    if (from) params.set('from', from);
    if (q.trim()) params.set('q', q.trim());
    params.set('limit', String(limit));

    setLoading(true);
    setError(null);
    fetch(`${endpoint}/query?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readTelemetryError(res, 'Events query failed'));
        setResult(await res.json() as ITelemetryQueryResult);
        setExpandedIndex(null);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load events');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [endpoint, q, rev, limit]);

  useEffect(() => {
    if (!live || !endpoint || typeof EventSource === 'undefined') {
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      return undefined;
    }
    const tailParams = new URLSearchParams();
    if (q.trim()) tailParams.set('q', q.trim());
    const qs = tailParams.toString();
    const es = new EventSource(qs ? `${endpoint}/tail?${qs}` : `${endpoint}/tail`);
    eventSourceRef.current = es;
    es.onmessage = (msg) => {
      try {
        const incoming = JSON.parse(msg.data) as ITelemetryEvent[];
        if (!Array.isArray(incoming) || incoming.length === 0) return;
        setResult((prev) => ({
          events: [...incoming.reverse(), ...prev.events].slice(0, 200),
          total: prev.total + incoming.length,
          hasMore: prev.hasMore,
        }));
      } catch {
        // ignore malformed SSE chunk
      }
    };
    return () => {
      es.close();
      eventSourceRef.current = null;
    };
  }, [live, endpoint, q]);

  if (!endpoint) return null;

  const addFilter = (field: string, value: string): void => {
    if (isFixed || !value) return;
    writeTelemetryUrlState({ q: appendQueryFilter(q, field, value) });
  };

  return (
    <div className="tel-block"
         data-test-id="telemetry-events">
      {error ? <div className="tel-error">{error}</div> : null}
      <div className="tel-card__head">
        <span className="tel-card__meta">
          {loading ? 'Loading events…' : `Showing ${result.events.length} of ${result.total} events`}
        </span>
        {settings.showLiveTail !== false ? (
          <button type="button"
                  className={`tel-btn${live ? ' tel-btn--live' : ''}`}
                  data-test-id="telemetry-live-toggle"
                  onClick={() => setLive((prev) => !prev)}>
            {live ? 'Live Tail: ON' : 'Live Tail'}
          </button>
        ) : null}
      </div>
      <div className="tel-table-wrap">
        {result.events.length === 0 ? (
          <div className="tel-empty">No events match the current query.</div>
        ) : (
          <table className="tel-table"
                 data-test-id="telemetry-events-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Stage</th>
                <th>Event</th>
                <th>Route / Path</th>
                <th>Tile</th>
                <th>Dur / Status</th>
                <th>Trace</th>
                <th>Details &amp; Data</th>
              </tr>
            </thead>
            <tbody>
              {result.events.map((ev, idx) => {
                const isErr = ev.kind === 'error' || ev.level === 'error' || ev.statusCode >= 500;
                const isExpanded = expandedIndex === idx;
                return [
                  <tr key={`row-${idx}-${ev.ts}`}
                      className={`tel-row${isErr ? ' tel-row--error' : ''}`}
                      onClick={() => setExpandedIndex(isExpanded ? null : idx)}>
                    <td className="tel-mono">{shortTime(ev.ts)}</td>
                    <td>
                      <span className={`tel-badge${isErr ? ' tel-badge--error' : ev.level === 'warn' ? ' tel-badge--warn' : ev.stage === 'client' ? ' tel-badge--client' : ''}`}>
                        {ev.stage}
                      </span>
                    </td>
                    <td className="tel-mono">
                      <button type="button"
                              className="tel-chip"
                              onClick={(e) => {
                                e.stopPropagation();
                                addFilter('event', ev.name);
                              }}>
                        {ev.name}
                      </button>
                    </td>
                    <td className="tel-mono">
                      {ev.route ? (
                        <button type="button"
                                className="tel-chip"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  addFilter('route', ev.route);
                                }}>
                          {ev.route}
                        </button>
                      ) : (ev.path || '—')}
                    </td>
                    <td className="tel-mono">{ev.tileName ? `${ev.tileName}${ev.tileSide ? `:${ev.tileSide}` : ''}` : '—'}</td>
                    <td className="tel-mono">
                      {`${ev.durationMs ? `${ev.durationMs}ms` : '—'}${ev.statusCode ? ` · ${ev.statusCode}` : ''}`}
                    </td>
                    <td>
                      {ev.traceId ? (
                        <button type="button"
                                className="tel-chip"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  addFilter('trace', ev.traceId);
                                }}>
                          {ev.traceId.slice(0, 13)}
                        </button>
                      ) : '—'}
                    </td>
                    <td>
                      {ev.message ? <div>{ev.message}</div> : null}
                      <div>
                        {Object.entries(ev.attrs).slice(0, 6).map(([k, v]) => (
                          <button key={k}
                                  type="button"
                                  className="tel-chip"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    addFilter(`data.${k}`, String(v ?? ''));
                                  }}>
                            {`${k}=${String(v ?? '')}`}
                          </button>
                        ))}
                      </div>
                    </td>
                  </tr>,
                  isExpanded ? (
                    <tr key={`detail-${idx}-${ev.ts}`}>
                      <td colSpan={8}
                          className="tel-detail">
                        {JSON.stringify(ev, null, 2)}
                      </td>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryEventsSettings>({
  Component: TelemetryEvents,
  defaultSettings() {
    return { query: '', limit: 150, showLiveTail: true };
  },
}));
