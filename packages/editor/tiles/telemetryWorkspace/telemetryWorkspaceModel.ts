import type { ITelemetryEvent } from '@mosetta/telemetry';
import { TELEMETRY_HEALTH_WINDOWS, TelemetryTimeRangeParser, type TTelemetryDataset, type TTelemetryHealthWindow } from '@mosetta/telemetry/query';
import { TELEMETRY_QUERY_PARAM } from '../../src/telemetry/telemetryState';
import { WorkbenchAddress, WORKBENCH_NODE_PARAM } from '../workbench/workbenchAddress';
import type { IProjectInfo } from '../workbench/projectInfo';

export type TWorkspaceWindow = TTelemetryHealthWindow;
export type TTelemetryView = 'health' | 'explorer' | 'alerts' | 'dashboards' | 'pipeline' | 'catalog';
export type TTelemetryViz = 'table' | 'timeseries' | 'kpi' | 'funnel';

export interface ITelemetryLocation {
  readonly base: string;
  readonly scopeId: string;
}

export type TDatasetRow = Readonly<Record<string, unknown>>;

export const TELEMETRY_VIEWS: ReadonlyArray<{ readonly view: TTelemetryView; readonly label: string }> = [
  { view: 'health', label: 'Health' },
  { view: 'explorer', label: 'Query Explorer' },
  { view: 'alerts', label: 'Alerts' },
  { view: 'dashboards', label: 'Dashboards' },
  { view: 'pipeline', label: 'Pipeline' },
  { view: 'catalog', label: 'Catalog' },
];

export const VIZ_OPTIONS: ReadonlyArray<{ readonly value: TTelemetryViz; readonly label: string }> = [
  { value: 'table', label: 'Table' },
  { value: 'timeseries', label: 'Chart' },
  { value: 'kpi', label: 'KPI' },
  { value: 'funnel', label: 'Funnel' },
];

export function windowOf(value: string | null, fallback: TWorkspaceWindow = '1h'): TWorkspaceWindow {
  return TELEMETRY_HEALTH_WINDOWS.find((window) => window === value) ?? fallback;
}

export function telemetryWindowBounds(window: TWorkspaceWindow, now = Date.now()): { readonly from: string; readonly to: string } {
  const range = TelemetryTimeRangeParser.parseLastRange(window, 0);
  const duration = range.kind === 'relative' ? range.durationMs : 60 * 60_000;
  return { from: new Date(now - duration).toISOString(), to: new Date(now).toISOString() };
}

export function telemetryHref(location: ITelemetryLocation, view: TTelemetryView, values?: Readonly<Record<string, string>>): string {
  const { pathname } = WorkbenchAddress.pathOfView(location.base, { view: 'telemetry' });
  const params = new URLSearchParams(values);
  if (view !== 'health') params.set('view', view);
  const search = params.toString();
  return WorkbenchAddress.scopeHref(search ? `${pathname}?${search}` : pathname, location.scopeId);
}

export function explorerHref(location: ITelemetryLocation, q: string): string {
  return telemetryHref(location, 'explorer', { [TELEMETRY_QUERY_PARAM]: q });
}

export function canvasHref(
  location: ITelemetryLocation,
  pages: IProjectInfo['pages'],
  event: Pick<ITelemetryEvent, 'pageId' | 'route' | 'nodeId'>,
): string | null {
  const page = pages.find(({ name }) => name === event.pageId)
    ?? pages.find(({ pattern }) => pattern === event.route);
  // pageId is the blueprint id and generally the page's storage name. Prefer the
  // published route mapping when it is available, including localized patterns.
  const name = page?.name ?? event.pageId;
  if (!name) return null;
  const { pathname, version } = WorkbenchAddress.pathOfView(location.base, {
    view: 'editor', kind: 'pages', page: name, revision: page?.rev,
  });
  const params = new URLSearchParams(version);
  if (event.nodeId) params.set(WORKBENCH_NODE_PARAM, event.nodeId);
  return WorkbenchAddress.scopeHref(`${pathname}?${params.toString()}`, location.scopeId);
}

export function datasetRows(dataset: TTelemetryDataset): readonly TDatasetRow[] {
  return dataset.rows as readonly TDatasetRow[];
}

export function printableCell(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'number') return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function metricDelta(row: TDatasetRow, key: string): string | null {
  const percentages = row.deltaPct as Readonly<Record<string, number | null>> | undefined;
  const percentage = percentages?.[key];
  if (percentage === undefined || percentage === null) return null;
  return `${percentage > 0 ? '+' : ''}${printableCell(percentage)}%`;
}

export function defaultViz(dataset: TTelemetryDataset): TTelemetryViz {
  return dataset.kind === 'events' ? 'table' : dataset.kind;
}
