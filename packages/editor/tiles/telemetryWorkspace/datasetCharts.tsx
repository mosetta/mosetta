import type { TTelemetryDataset } from '@mosetta/telemetry/query';
import type { ReactElement } from 'react';
import { datasetRows, metricDelta, printableCell } from './telemetryWorkspaceModel';

function MetricComparison({ current, previous }: {
  readonly current: number;
  readonly previous?: number | null;
}): ReactElement {
  const scale = Math.max(Math.abs(current), Math.abs(previous ?? 0)) || 1;
  const y = (value: number): number => 20 - 15 * value / scale;
  const baseline = previous == null ? 'No previous value' : `Previous ${printableCell(previous)}`;
  return (
    <svg className="tel-workspace__metric-comparison"
         data-test-id="telemetry-kpi-comparison"
         viewBox="0 0 64 40"
         role="img"
         aria-label={`${baseline}, current ${printableCell(current)}`}>
      <path className="tel-workspace__chart-axis"
            d="M4 20H60" />
      {previous != null ? (
        <>
          <path className="tel-workspace__chart-line"
                d={`M10 ${y(previous)}L54 ${y(current)}`} />
          <circle className="tel-workspace__chart-point"
                  cx="10"
                  cy={y(previous)}
                  r="3" />
        </>
      ) : null}
      <circle className="tel-workspace__chart-point"
              cx="54"
              cy={y(current)}
              r="3" />
    </svg>
  );
}

export function MetricCards({ dataset, compactGraphics }: {
  readonly dataset: TTelemetryDataset;
  readonly compactGraphics?: boolean;
}): ReactElement {
  const row = datasetRows(dataset)[0];
  const metrics = dataset.columns.filter(({ role }) => role === 'metric');
  const previous = row.prev as Readonly<Record<string, number | null>> | undefined;
  if (metrics.length === 0) return <p className="tel-empty">Choose an aggregation to display a KPI.</p>;
  return (
    <div className="tel-kpis"
         data-test-id="telemetry-dataset-kpi">
      {metrics.map(({ key, label, unit }) => {
        const value = row[key];
        const delta = metricDelta(row, key);
        return (
          <div key={key}
               className="tel-kpi">
            <div className="tel-kpi__label">{label}</div>
            <div className="tel-kpi__value">{printableCell(value)}{unit ? `\u00A0${unit}` : ''}</div>
            {delta ? <span className="tel-workspace__delta">{delta} vs previous</span> : null}
            {compactGraphics && typeof value === 'number' ? (
              <MetricComparison current={value}
                                previous={previous?.[key]} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

const CHART_WIDTH = 760;
const CHART_HEIGHT = 184;

export function TimeseriesChart({ dataset }: { readonly dataset: TTelemetryDataset }): ReactElement {
  const rows = datasetRows(dataset);
  const timeKey = dataset.columns.find(({ role }) => role === 'time')?.key;
  const metrics = dataset.columns.filter(({ role }) => role === 'metric');
  if (!timeKey || metrics.length === 0) return <p className="tel-empty">Add a time bucket to draw a chart.</p>;

  const times = rows.map((row) => Date.parse(String(row[timeKey])));
  const start = Math.min(...times);
  const end = Math.max(...times);
  const last = rows.length - 1;
  return (
    <div className="tel-workspace__charts"
         data-test-id="telemetry-dataset-timeseries">
      {metrics.map(({ key, label, unit }) => {
        const values = rows.map((row) => (typeof row[key] === 'number' ? row[key] : 0));
        const bottom = Math.min(0, ...values);
        const top = Math.max(0, ...values);
        const points = values.map((value, i) => {
          const time = Number.isFinite(times[i]) ? (times[i] - start) / (end - start || 1) : i / (last || 1);
          return [12 + time * (CHART_WIDTH - 24), 12 + (1 - (value - bottom) / (top - bottom || 1)) * (CHART_HEIGHT - 24)] as const;
        });
        return (
          <figure key={key}
                  className="tel-workspace__chart">
            <figcaption>{label}{unit ? ` (${unit})` : ''}</figcaption>
            <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                 role="img"
                 aria-label={`Time series for ${label}`}>
              <path className="tel-workspace__chart-axis"
                    d={`M12,12 V${CHART_HEIGHT - 12} H${CHART_WIDTH - 12}`} />
              <polyline className="tel-workspace__chart-line"
                        points={points.map((point) => point.join(',')).join(' ')} />
              {points.map(([x, y], i) => (
                <circle key={i}
                        className="tel-workspace__chart-point"
                        cx={x}
                        cy={y}
                        r={4}>
                  <title>{String(rows[i][timeKey])}{'\u00A0· '}{printableCell(values[i])}{unit ? `\u00A0${unit}` : ''}</title>
                </circle>
              ))}
            </svg>
          </figure>
        );
      })}
    </div>
  );
}

export function FunnelChart({ dataset }: { readonly dataset: TTelemetryDataset }): ReactElement {
  if (dataset.kind !== 'funnel') return <p className="tel-empty">Run a funnel query to show step conversion.</p>;
  const group = dataset.columns.find(({ key, role }) => role === 'group' && key !== 'step' && key !== 'label');

  return (
    <div className="tel-workspace__funnel"
         data-test-id="telemetry-dataset-funnel">
      {datasetRows(dataset).map((row, i) => (
        <div key={i}
             className="tel-workspace__funnel-step">
          {group ? <span className="tel-card__meta">{group.label} {printableCell(row[group.key])}</span> : null}
          <div>{printableCell(row.label)} <strong>{printableCell(row.count)}</strong></div>
          <svg width="100%"
               height="12"
               role="img"
               aria-label={`${printableCell(row.conversionFromFirstPct)}% of first step`}>
            <rect className="tel-workspace__funnel-track"
                  width="100%"
                  height="12"
                  rx="4" />
            <rect className="tel-workspace__funnel-bar"
                  width={`${Number(row.conversionFromFirstPct) || 0}%`}
                  height="12"
                  rx="4" />
          </svg>
          <span className="tel-card__meta">
            {row.conversionFromFirstPct === null ? '—' : `${printableCell(row.conversionFromFirstPct)}% of first step`}
            {row.step !== 1 && row.conversionFromPreviousPct != null
              ? `\u00A0· ${printableCell(row.conversionFromPreviousPct)}% of previous step` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}
