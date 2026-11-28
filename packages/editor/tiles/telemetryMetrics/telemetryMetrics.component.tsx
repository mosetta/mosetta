import { defineComponentSide, markInternalTile, useDiOptional, useRoute, useSettings } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IAggregateColumn, IAggregateResult } from '@mosetta/telemetry';
import { appendQueryFilter } from '@mosetta/telemetry/query';
import { useEffect, useState } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { basePathOf } from '../workbench/workbenchAddress';
import {
  beginTelemetryFetch,
  defaultFromForQuery,
  readTelemetryError,
  telemetryPageHref,
  TTelemetryWindow,
  useTelemetryQueryState,
  writeTelemetryUrlState,
} from '../../src/telemetry/telemetryState';
import '../content/workbenchScale.css';
import '../../src/telemetry/telemetryShared.css';

interface ITelemetryMetricsSettings {
  readonly query?: string;
  readonly window?: TTelemetryWindow;
  readonly title?: string;
  readonly showPresets?: boolean;
}

const DEFAULT_METRICS_QUERY = 'event=request.end | count, p95(duration) by route';

const METRIC_PRESETS: ReadonlyArray<{ readonly label: string; readonly query: string }> = [
  { label: 'Requests by route', query: 'event=request.end | count, p95(duration) by route' },
  { label: 'Traffic over time (5m)', query: 'event=request.start | count, errors by time(5m)' },
  { label: 'Errors by tile', query: 'level=error | count, traces by tile' },
  { label: 'SSR latency (p50/p95)', query: 'event=ssr.render | count, p50(duration), p95(duration) by route' },
  { label: 'Status codes', query: 'event=request.end | count by status' },
];

function formatMetricValue(val: string | number | undefined, col: IAggregateColumn): string {
  if (val === undefined) return '0';
  if (typeof val === 'number' && col.unit === 'ms') return `${val}ms`;
  return String(val);
}

function shortBucketLabel(iso: string): string {
  const t = iso.indexOf('T');
  if (t < 0) return iso;
  return iso.slice(t + 1, t + 16);
}

function TimeseriesChart({ result, metric }: { readonly result: IAggregateResult; readonly metric: IAggregateColumn }) {
  const width = 920;
  const height = 220;
  const padL = 48;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const values = result.rows.map((r) => Number(r[metric.key] ?? 0));
  const maxVal = Math.max(1, ...values);
  const count = Math.max(1, result.rows.length);
  const step = plotW / count;
  const barW = Math.max(4, Math.min(36, step * 0.72));
  const labelEvery = Math.max(1, Math.ceil(count / 8));

  return (
    <svg className="tel-svg"
         viewBox={`0 0 ${width} ${height}`}
         data-test-id="telemetry-metrics-timeseries">
      <line x1={padL}
            y1={padT + plotH}
            x2={padL + plotW}
            y2={padT + plotH}
            stroke="#cbd5e1"
            strokeWidth={1} />
      <text x={padL - 8}
            y={padT + 8}
            textAnchor="end"
            fontSize="10"
            fill="#64748b">
        {formatMetricValue(maxVal, metric)}
      </text>
      <text x={padL - 8}
            y={padT + plotH}
            textAnchor="end"
            fontSize="10"
            fill="#64748b">
        0
      </text>
      {result.rows.map((row, idx) => {
        const val = Number(row[metric.key] ?? 0);
        const barH = Math.max(val > 0 ? 2 : 0, (val / maxVal) * plotH);
        const x = padL + idx * step + (step - barW) / 2;
        const y = padT + plotH - barH;
        const label = shortBucketLabel(String(row._bucket ?? ''));
        return (
          <g key={`${label}-${idx}`}>
            <rect x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={2}
                  fill="#2563eb">
              <title>{`${label}: ${formatMetricValue(val, metric)}`}</title>
            </rect>
            {idx % labelEvery === 0 ? (
              <text x={x + barW / 2}
                    y={padT + plotH + 18}
                    textAnchor="middle"
                    fontSize="10"
                    fill="#64748b">
                {label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function TelemetryMetrics() {
  const settings = useSettings<ITelemetryMetricsSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, rev, isFixed } = useTelemetryQueryState({ query: settings.query, window: settings.window });

  const effectiveQuery = q.trim() || DEFAULT_METRICS_QUERY;
  const [result, setResult] = useState<IAggregateResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    const ctrl = new AbortController();
    const done = beginTelemetryFetch();
    const params = new URLSearchParams();
    const from = defaultFromForQuery(effectiveQuery);
    if (from) params.set('from', from);
    params.set('q', effectiveQuery);

    setLoading(true);
    setError(null);
    fetch(`${endpoint}/aggregate?${params.toString()}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readTelemetryError(res, 'Aggregate query failed'));
        setResult(await res.json() as IAggregateResult);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to run aggregate query');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [endpoint, effectiveQuery, rev]);

  if (!endpoint) return null;

  const metricCols = result?.columns.filter((c) => c.role === 'metric') ?? [];
  const groupCols = result?.columns.filter((c) => c.role === 'group') ?? [];
  const primaryMetric = metricCols[0];

  const drillDownGroup = (colKey: string, val: string): void => {
    if (!val) return;
    const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry/metrics');
    const base = basePathOf(route?.pattern ?? null, pathname);
    const filterOnly = effectiveQuery.split('|')[0].trim();
    const nextQ = appendQueryFilter(filterOnly, colKey, val);
    const href = telemetryPageHref(base, 'events', { q: nextQ }, scopeId);
    if (router?.active) void router.navigate(href);
    else if (typeof window !== 'undefined') window.location.assign(href);
  };

  return (
    <div className="tel-block"
         data-test-id="telemetry-metrics">
      {!isFixed && settings.showPresets !== false ? (
        <div className="tel-presets">
          {METRIC_PRESETS.map((preset) => (
            <button key={preset.label}
                    type="button"
                    className={`tel-btn${effectiveQuery === preset.query ? ' tel-btn--active' : ''}`}
                    onClick={() => writeTelemetryUrlState({ q: preset.query })}>
              {preset.label}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <div className="tel-error">{error}</div> : null}

      <div className="tel-card">
        <div className="tel-card__head">
          <h2 className="tel-card__title">{settings.title || effectiveQuery}</h2>
          <span className="tel-card__meta">
            {loading ? 'Running…' : result ? `${result.totalEvents} matched events · ${result.rows.length} rows` : ''}
          </span>
        </div>

        {!result || result.rows.length === 0 ? (
          <div className="tel-empty">
            {loading ? 'Aggregating…' : 'No matching events for this aggregation.'}
          </div>
        ) : result.kind === 'scalar' ? (
          <div className="tel-kpis"
               data-test-id="telemetry-metrics-scalar">
            {metricCols.map((col) => (
              <div key={col.key}
                   className="tel-kpi">
                <div className="tel-kpi__label">{col.label}</div>
                <div className="tel-kpi__value">{formatMetricValue(result.rows[0]?.[col.key], col)}</div>
              </div>
            ))}
          </div>
        ) : (
          <>
            {result.kind === 'timeseries' && primaryMetric ? (
              <TimeseriesChart result={result}
                               metric={primaryMetric} />
            ) : null}

            {result.kind === 'table' && primaryMetric && groupCols.length > 0 ? (
              <div className="tel-bars"
                   data-test-id="telemetry-metrics-bars">
                {(() => {
                  const maxVal = Math.max(1, ...result.rows.map((r) => Number(r[primaryMetric.key] ?? 0)));
                  const firstGroup = groupCols[0];
                  return result.rows.slice(0, 15).map((row, idx) => {
                    const label = groupCols.map((g) => String(row[g.key] || '(empty)')).join(' · ');
                    const val = Number(row[primaryMetric.key] ?? 0);
                    const pct = Math.max(1, (val / maxVal) * 100);
                    return (
                      <div key={`${label}-${idx}`}
                           className="tel-bars__row">
                        <button type="button"
                                className="tel-bars__label"
                                title={label}
                                onClick={() => drillDownGroup(firstGroup.key, String(row[firstGroup.key] ?? ''))}>
                          {label}
                        </button>
                        <div className="tel-bars__track">
                          <div className="tel-bars__fill"
                               style={{ width: `${pct}%` }} />
                        </div>
                        <div className="tel-bars__val">{formatMetricValue(val, primaryMetric)}</div>
                      </div>
                    );
                  });
                })()}
              </div>
            ) : null}

            <div className="tel-table-wrap">
              <table className="tel-table"
                     data-test-id="telemetry-metrics-table">
                <thead>
                  <tr>
                    {result.columns.map((col) => <th key={col.key}>{col.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row, idx) => (
                    <tr key={`agg-${idx}`}>
                      {result.columns.map((col) => (
                        <td key={col.key}
                            className="tel-mono">
                          {col.role === 'time'
                            ? shortBucketLabel(String(row[col.key] ?? ''))
                            : col.role === 'metric'
                              ? formatMetricValue(row[col.key], col)
                              : String(row[col.key] || '(empty)')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default markInternalTile(defineComponentSide<ITelemetryMetricsSettings>({
  Component: TelemetryMetrics,
  defaultSettings() {
    return { query: '', showPresets: true };
  },
}));
