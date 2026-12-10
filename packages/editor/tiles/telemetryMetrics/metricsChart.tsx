import type { IAggregateColumn, IAggregateResult } from '@mosetta/telemetry';
import type { ReactElement } from 'react';
import { TelemetryFormat } from '../../src/telemetry/telemetryFormat';

export interface ITimeseriesChartProps {
  readonly result: IAggregateResult;
  readonly metric: IAggregateColumn;
}

export interface IMetricBarsProps {
  readonly result: IAggregateResult;
  readonly primaryMetric: IAggregateColumn;
  readonly groupCols: readonly IAggregateColumn[];
  readonly onDrillDown: (colKey: string, val: string) => void;
}

export interface IMetricsScalarGridProps {
  readonly result: IAggregateResult;
  readonly metricCols: readonly IAggregateColumn[];
}

export interface IMetricsTableProps {
  readonly result: IAggregateResult;
}

export function TimeseriesChart({ result, metric }: ITimeseriesChartProps): ReactElement {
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
        {TelemetryFormat.formatMetricValue(maxVal, metric)}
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
        const label = TelemetryFormat.shortBucketLabel(String(row._bucket ?? ''));
        return (
          <g key={`${label}-${idx}`}>
            <rect x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={2}
                  fill="#2563eb">
              <title>{`${label}: ${TelemetryFormat.formatMetricValue(val, metric)}`}</title>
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

export function MetricsScalarGrid({ result, metricCols }: IMetricsScalarGridProps): ReactElement {
  return (
    <div className="tel-kpis"
         data-test-id="telemetry-metrics-scalar">
      {metricCols.map((col) => (
        <div key={col.key}
             className="tel-kpi">
          <div className="tel-kpi__label">{col.label}</div>
          <div className="tel-kpi__value">{TelemetryFormat.formatMetricValue(result.rows[0]?.[col.key], col)}</div>
        </div>
      ))}
    </div>
  );
}

export function MetricBars({ result, primaryMetric, groupCols, onDrillDown }: IMetricBarsProps): ReactElement {
  const maxVal = Math.max(1, ...result.rows.map((r) => Number(r[primaryMetric.key] ?? 0)));
  const firstGroup = groupCols[0];

  return (
    <div className="tel-bars"
         data-test-id="telemetry-metrics-bars">
      {result.rows.slice(0, 15).map((row, idx) => {
        const label = groupCols.map((g) => String(row[g.key] || '(empty)')).join('\u00A0· ');
        const val = Number(row[primaryMetric.key] ?? 0);
        const pct = Math.max(1, (val / maxVal) * 100);
        return (
          <div key={`${label}-${idx}`}
               className="tel-bars__row">
            <button type="button"
                    className="tel-bars__label"
                    title={label}
                    onClick={() => onDrillDown(firstGroup.key, String(row[firstGroup.key] ?? ''))}>
              {label}
            </button>
            <div className="tel-bars__track">
              <div className="tel-bars__fill"
                   style={{ width: `${pct}%` }} />
            </div>
            <div className="tel-bars__val">{TelemetryFormat.formatMetricValue(val, primaryMetric)}</div>
          </div>
        );
      })}
    </div>
  );
}

function formatTableCell(row: Readonly<Record<string, string | number>>, col: IAggregateColumn): string {
  if (col.role === 'time') return TelemetryFormat.shortBucketLabel(String(row[col.key] ?? ''));
  if (col.role === 'metric') return TelemetryFormat.formatMetricValue(row[col.key], col);
  return String(row[col.key] || '(empty)');
}

export function MetricsTable({ result }: IMetricsTableProps): ReactElement {
  return (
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
                  {formatTableCell(row, col)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
