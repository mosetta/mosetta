/**
 * @ui-surface workbench.telemetry-metrics — Telemetry time-series metrics view
 * @ui-case workbench.telemetry-metrics.presets-and-visualizations — Metrics view switches query presets, renders scalar, timeseries, and table bar aggregations with drill-down, and surfaces errors
 */
import { Errors } from '@mosetta/core';
import { defineComponentSide, useDiOptional, useIsPreviewMode, useRoute, useSettings } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import type { IAggregateResult } from '@mosetta/telemetry';
import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import { useEffect, useState, type ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';
import { useSelectedScope } from '../workbench/selectedScope';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';
import { PREVIEW_TELEMETRY_METRICS } from '../../src/telemetry/telemetryPreviewData';
import {
  TelemetryStateStore,
  telemetryStateStore,
  type TTelemetryWindow,
  useTelemetryQueryState,
} from '../../src/telemetry/telemetryState';
import { MetricBars, MetricsScalarGrid, MetricsTable, TimeseriesChart } from './metricsChart';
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

interface IMetricsResultBodyProps {
  readonly result: IAggregateResult | null;
  readonly loading: boolean;
  readonly onDrillDown: (colKey: string, val: string) => void;
}

function MetricsResultBody({ result, loading, onDrillDown }: IMetricsResultBodyProps): ReactElement {
  if (!result || result.rows.length === 0) {
    return (
      <div className="tel-empty">
        {loading ? 'Aggregating…' : 'No matching events for this aggregation.'}
      </div>
    );
  }
  const metricCols = result.columns.filter((c) => c.role === 'metric');
  const groupCols = result.columns.filter((c) => c.role === 'group');
  const primaryMetric = metricCols[0];

  if (result.kind === 'scalar') {
    return (
      <MetricsScalarGrid result={result}
                         metricCols={metricCols} />
    );
  }

  return (
    <>
      {result.kind === 'timeseries' && primaryMetric ? (
        <TimeseriesChart result={result}
                         metric={primaryMetric} />
      ) : null}

      {result.kind === 'table' && primaryMetric && groupCols.length > 0 ? (
        <MetricBars result={result}
                    primaryMetric={primaryMetric}
                    groupCols={groupCols}
                    onDrillDown={onDrillDown} />
      ) : null}

      <MetricsTable result={result} />
    </>
  );
}

function formatMetricsMeta(loading: boolean, result: IAggregateResult | null): string {
  if (loading) return 'Running…';
  return result ? `${result.totalEvents} matched events\u00A0· ${result.rows.length} rows` : '';
}

function TelemetryMetrics(): ReactElement | null {
  const preview = useIsPreviewMode();
  const settings = useSettings<ITelemetryMetricsSettings>();
  const endpoint = useHostCapability('telemetry');
  const route = useRoute();
  const router = useDiOptional(ROUTER_TOKEN);
  const scopeId = useSelectedScope();
  const { q, rev, isFixed } = useTelemetryQueryState({ query: settings.query, window: settings.window });

  const effectiveQuery = q.trim() || DEFAULT_METRICS_QUERY;
  const [result, setResult] = useState<IAggregateResult | null>(() => (preview ? PREVIEW_TELEMETRY_METRICS : null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (preview || !endpoint) return undefined;
    const ctrl = new AbortController();
    const done = telemetryStateStore.beginFetch();
    const client = new TelemetryClient(endpoint);

    setLoading(true);
    setError(null);
    client.fetchAggregate({ query: effectiveQuery, signal: ctrl.signal })
      .then((data) => {
        setResult(data);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setError(Errors.toError(err).message || 'Failed to run aggregate query');
      })
      .finally(() => {
        done();
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      done();
    };
  }, [preview, endpoint, effectiveQuery, rev]);

  if (!preview && !endpoint) return null;

  const displayedResult = preview ? PREVIEW_TELEMETRY_METRICS : result;
  const drillDownGroup = (colKey: string, val: string): void => {
    if (preview || !val) return;
    const pathname = route?.path ?? (typeof window !== 'undefined' ? window.location.pathname : '/workbench/telemetry/metrics');
    const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
    const filterOnly = effectiveQuery.split('|')[0].trim();
    const nextQ = TelemetryTimeRangeParser.appendQueryFilter(filterOnly, colKey, val);
    const href = TelemetryStateStore.buildPageHref({ base, section: 'events', q: nextQ, scopeId });
    TelemetryStateStore.navigate({ href, router });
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
                    onClick={() => {
                      if (!preview) telemetryStateStore.writeUrlState({ q: preset.query });
                    }}>
              {preset.label}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <div className="tel-error">{error}</div> : null}

      <div className="tel-card">
        <div className="tel-card__head">
          <h2 className="tel-card__title">{settings.title || effectiveQuery}</h2>
          <span className="tel-card__meta">{formatMetricsMeta(!preview && loading, displayedResult)}</span>
        </div>

        <MetricsResultBody result={displayedResult}
                           loading={!preview && loading}
                           onDrillDown={drillDownGroup} />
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
