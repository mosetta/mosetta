import type { TTelemetryDataset } from '@mosetta/telemetry/query';
import { useState, type ReactElement } from 'react';
import { datasetRows, metricDelta, printableCell, type TDatasetRow, type TTelemetryViz } from './telemetryWorkspaceModel';

import { FunnelChart, MetricCards, TimeseriesChart } from './datasetCharts';

type TColumn = TTelemetryDataset['columns'][number];
interface ISort {
  readonly key: string;
  readonly descending: boolean;
}

export function DatasetWarnings({ dataset }: { readonly dataset: TTelemetryDataset }): ReactElement | null {
  return dataset.meta.warnings.length > 0 ? (
    <ul className="tel-workspace__warnings"
        data-test-id="telemetry-query-warnings">
      {dataset.meta.warnings.map((warning) => <li key={warning}>{warning}</li>)}
    </ul>
  ) : null;
}

function sourceOrder(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return printableCell(left).localeCompare(printableCell(right), undefined, { numeric: true });
}

function MagnitudeBar({ value, maximum }: { readonly value: number; readonly maximum: number }): ReactElement {
  return (
    <svg className="tel-workspace__metric-magnitude"
         data-test-id="telemetry-table-magnitude"
         viewBox="0 0 100 8"
         aria-hidden="true">
      <rect className="tel-workspace__funnel-track"
            width="100"
            height="8"
            rx="3" />
      <rect className="tel-workspace__funnel-bar"
            width={100 * Math.abs(value) / maximum}
            height="8"
            rx="3" />
    </svg>
  );
}

function RowsTable({ columns, rows, sort, onSort, compactGraphics }: {
  readonly columns: readonly TColumn[];
  readonly rows: readonly TDatasetRow[];
  readonly sort?: ISort | null;
  readonly onSort?: (key: string) => void;
  readonly compactGraphics?: boolean;
}): ReactElement {
  const metric = compactGraphics ? columns.find(({ role }) => role === 'metric')?.key : undefined;
  const maximum = metric ? rows.reduce((largest, row) => {
    const value = row[metric];
    return typeof value === 'number' ? Math.max(largest, Math.abs(value)) : largest;
  }, 0) || 1 : 1;
  return (
    <div className="tel-table-wrap">
      <table className="tel-table"
             data-test-id="telemetry-dataset-table">
        <thead>
          <tr>{columns.map(({ key, label }) => (
            <th key={key}
                scope="col"
                aria-sort={sort?.key === key ? (sort.descending ? 'descending' : 'ascending') : undefined}>
              {onSort ? (
                <button type="button"
                        className="tel-workspace__sort"
                        onClick={() => onSort(key)}>
                  {label}{sort?.key === key ? (sort.descending ? '\u00A0↓' : '\u00A0↑') : ''}
                </button>
              ) : label}
            </th>
          ))}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => <tr key={i}>
            {columns.map(({ key, unit }) => {
              const delta = metricDelta(row, key);
              const value = row[key];
              return <td key={key}>
                {printableCell(value)}{typeof value === 'number' && unit ? `\u00A0${unit}` : ''}
                {delta !== null ? <span className="tel-workspace__delta">{delta}</span> : null}
                {key === metric && typeof value === 'number' ? (
                  <MagnitudeBar value={value}
                                maximum={maximum} />
                ) : null}
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>
    </div>
  );
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  const formula = typeof value === 'string' && /^[\s]*[=+\-@]/.test(text);
  return `"${formula ? '\'' : ''}${text.replaceAll('"', '""')}"`;
}

export function datasetCsv(columns: readonly TColumn[], rows: readonly TDatasetRow[]): string {
  const keys = columns.map(({ key }) => key);
  const metricKeys = keys.filter((key) => rows.some((row) => row.prev && typeof row.prev === 'object' && key in row.prev));
  const companions = ['prev', 'delta', 'deltaPct'];
  const header = [...keys, ...metricKeys.flatMap((metric) => companions.map((key) => `${metric}_${key}`))];
  const body = rows.map((row) => [...keys.map((key) => row[key]), ...metricKeys.flatMap((metric) => companions.map(
    (key) => (row[key] as Readonly<Record<string, unknown>> | undefined)?.[metric],
  ))]);
  return [header, ...body].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

function exportResult(data: string, format: 'csv' | 'json'): void {
  const url = URL.createObjectURL(new Blob([data], { type: `${format === 'csv' ? 'text/csv' : 'application/json'};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `telemetry.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function DatasetVisualization({ dataset, viz, compactGraphics }: {
  readonly dataset: TTelemetryDataset;
  readonly viz: TTelemetryViz;
  readonly compactGraphics?: boolean;
}): ReactElement {
  if (dataset.rows.length === 0) return <p className="tel-empty">No rows in this period.</p>;
  if (viz === 'kpi') return <MetricCards dataset={dataset}
                                         compactGraphics={compactGraphics} />;
  if (viz === 'timeseries') return <TimeseriesChart dataset={dataset} />;
  if (viz === 'funnel') return <FunnelChart dataset={dataset} />;
  return <RowsTable columns={dataset.columns}
                    rows={datasetRows(dataset)}
                    compactGraphics={compactGraphics} />;
}

export function ExplorerDataset({ dataset, viz }: {
  readonly dataset: TTelemetryDataset;
  readonly viz: TTelemetryViz;
}): ReactElement {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [sort, setSort] = useState<ISort | null>(null);
  const columns = dataset.columns.filter(({ key }) => !hidden.has(key));
  const rows = sort ? [...datasetRows(dataset)].sort((left, right) => (
    sourceOrder(left[sort.key], right[sort.key]) * (sort.descending ? -1 : 1)
  )) : datasetRows(dataset);
  const changeSort = (key: string): void => setSort((old) => ({
    key, descending: old?.key === key && !old.descending,
  }));
  const toggleColumn = (key: string): void => setHidden((old) => {
    const next = new Set(old);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  return (
    <>
      <DatasetWarnings dataset={dataset} />
      {rows.length === 0 ? <p className="tel-empty">No rows in this period.</p> : (
        <>
          <div className="tel-workspace__toolbar">
            {viz === 'table' ? (
              <details className="tel-workspace__columns"
                       data-test-id="telemetry-explorer-columns">
                <summary>Columns</summary>
                <div className="tel-workspace__column-options">
                  {dataset.columns.map(({ key, label }) => <label key={key}>
                    <input type="checkbox"
                           checked={!hidden.has(key)}
                           disabled={!hidden.has(key) && columns.length === 1}
                           onChange={() => toggleColumn(key)} /> {label}
                  </label>)}
                </div>
              </details>
            ) : null}
            <button type="button"
                    className="tel-btn"
                    data-test-id="telemetry-export-csv"
                    onClick={() => exportResult(datasetCsv(columns, rows), 'csv')}>Export CSV</button>
            <button type="button"
                    className="tel-btn"
                    data-test-id="telemetry-export-json"
                    onClick={() => exportResult(JSON.stringify({ ...dataset, columns, rows }, null, 2), 'json')}>Export JSON</button>
          </div>
          {viz === 'table' ? <RowsTable columns={columns}
                                        rows={rows}
                                        sort={sort}
                                        onSort={changeSort} />
            : <DatasetVisualization dataset={dataset}
                                    viz={viz} />}
        </>
      )}
    </>
  );
}
