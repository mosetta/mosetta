import type { ITelemetryDashboardDefinition, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import type { IExplorerSavedQuery } from './telemetryExplorer';

const ACTION_FINISH = 'stage=action (event=action.ok or event=action.error)';

export const TELEMETRY_DASHBOARD_PRESETS: readonly ITelemetryDashboardDefinition[] = [
  {
    slug: 'site-health',
    title: 'Site health',
    description: 'Traffic, errors, and the blocks responsible for them.',
    widgets: [
      { id: 'errors', title: 'Errors', viz: 'kpi', query: '| stats errors, error_rate | compare prev' },
      { id: 'traffic', title: 'Traffic and errors', viz: 'timeseries', query: '| stats count, errors by time(5m)' },
      { id: 'tiles', title: 'Blocks with errors', viz: 'table', query: 'has:tileName | stats errors by tileBrand, tileName, tileVersion | sort errors desc | limit 10' },
      { id: 'fingerprints', title: 'Error fingerprints', viz: 'table', query: 'has:errorFingerprint | stats errors by errorFingerprint | sort errors desc | limit 10' },
    ],
  },
  {
    slug: 'speed-and-server-actions',
    title: 'Speed and Server Actions',
    description: 'Action latency and failure rates.',
    widgets: [
      { id: 'latency', title: 'Action latency', viz: 'timeseries', query: `${ACTION_FINISH} | stats p50(duration), p95(duration) by time(5m)`, span: 2 },
      { id: 'slow-actions', title: 'Slowest actions', viz: 'table', query: `${ACTION_FINISH} | stats p95(duration) by attrs.actionName | sort p95_duration desc | limit 10` },
      { id: 'action-errors', title: 'Error rate by action', viz: 'table', query: `${ACTION_FINISH} | stats error_rate, count by attrs.actionName | sort error_rate desc | limit 10` },
    ],
  },
  {
    slug: 'engagement-and-funnel',
    title: 'Engagement and funnel',
    description: 'Visitors, popular pages and blocks, and the path from a request to client hydration.',
    widgets: [
      { id: 'visitors', title: 'Unique visitors', viz: 'kpi', query: '| stats uniq(visitor) | compare prev' },
      { id: 'pages', title: 'Most visited pages', viz: 'table', query: 'event=request.end | stats uniq(visitor) by route | sort uniq_visitor desc | limit 10' },
      { id: 'blocks', title: 'Most visited blocks', viz: 'table', query: 'has:tileName | stats uniq(visitor) by tileBrand, tileName | sort uniq_visitor desc | limit 10' },
      { id: 'hydration', title: 'Request to hydration', viz: 'funnel', query: '| funnel (event=request.start) -> (event=request.end) -> (event=client.hydrated)' },
    ],
  },
];

export function newTelemetryWidget(saved?: Pick<IExplorerSavedQuery, 'q' | 'viz'>, title = 'Query results'): ITelemetryDashboardWidget {
  return { id: crypto.randomUUID(), title, viz: saved?.viz ?? 'table', query: saved?.q || '| stats count by route' };
}

export function telemetryDashboardSlug(title: string): string {
  return title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80).replace(/-$/, '');
}
