import type { ITelemetryEvent } from '@mosetta/telemetry';
import { WorkbenchAddress, WORKBENCH_NODE_PARAM } from '../workbench/workbenchAddress';
import type { IProjectInfo } from '../workbench/projectInfo';

export interface ITelemetryLocation {
  readonly base: string;
  readonly scopeId: string;
}

export function telemetryHref(location: ITelemetryLocation, view: 'alerts' | 'explorer', values?: Readonly<Record<string, string>>): string {
  const { pathname } = WorkbenchAddress.pathOfView(location.base, { view: 'telemetry' });
  const params = new URLSearchParams(values);
  params.set('view', view);
  const search = params.toString();
  return WorkbenchAddress.scopeHref(search ? `${pathname}?${search}` : pathname, location.scopeId);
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

export function printableCell(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'number') return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
