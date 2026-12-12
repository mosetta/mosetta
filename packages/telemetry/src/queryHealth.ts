export const TELEMETRY_HEALTH_WINDOWS = ['15m', '1h', '24h', '7d', '14d', '30d', '90d', '180d'] as const;

export type TTelemetryHealthWindow = (typeof TELEMETRY_HEALTH_WINDOWS)[number];

export interface ITelemetryHealthQueryOptions {
  readonly window: TTelemetryHealthWindow;
  readonly group: 'route' | 'tile';
}

export interface ITelemetryHealthSampleBounds {
  readonly from?: string;
  readonly to?: string;
}

export const TELEMETRY_MQL_GUIDE = {
  filters: 'Combine comparisons, has:<field>, and free text with AND, OR, NOT and parentheses. Custom fields use attrs.<key>.',
  time: 'Specify last=1h, last=7d, or supply ISO from/to. The default window is 1h.',
  stats: '| stats count, errors, traces, visitors, error_rate, p99(duration), uniq(visitor), count_if(status>=500) by route, time(5m)',
  compare: 'Use | compare prev, | compare 24h, or | compare 7d on an aggregate. Values in prev, delta, and deltaPct are keyed by metric.',
  funnel: '| funnel (event="view") -> (event="signup") by attrs.variant. Steps must occur in order for the same visitor. Use 2–6 steps.',
  ordering: 'Use | sort errors desc to order aggregates and | limit 20 to bound event or aggregate rows.',
} as const;

/** Queries powering Workbench Health and the MCP site health summary. */
export function telemetryHealthQueries({ window, group }: ITelemetryHealthQueryOptions): readonly { readonly id: string; readonly q: string }[] {
  const metrics = 'stats count, errors, error_rate, p95(duration)';
  const dimensions = group === 'route' ? 'route' : 'tileBrand, tileName, tileVersion';
  const tileFilter = group === 'tile' ? ' has:tileName' : '';
  return [
    { id: 'summary', q: `last=${window} | ${metrics} | compare prev` },
    { id: 'groups', q: `last=${window}${tileFilter} | ${metrics} by ${dimensions} | sort errors desc | limit 20 | compare prev` },
    { id: 'errors', q: `last=${window} has:errorFingerprint | stats errors by errorFingerprint | sort errors desc | limit 5` },
  ];
}

/** Quotes a literal using MQL's backslash and quote rules. */
export function quoteTelemetryValue(value: string): string {
  return `"${value.replace(/(["\\])/g, '\\$1')}"`;
}

/** Fetch representative events for the fingerprints shown in Health, within the original time bounds. */
export function telemetryHealthSamples(
  rows: readonly Readonly<Record<string, unknown>>[],
  { from, to }: ITelemetryHealthSampleBounds,
): readonly { readonly id: string; readonly q: string; readonly from?: string; readonly to?: string }[] {
  return rows.flatMap(({ error }) => typeof error === 'string' && error
    ? [{ id: error, q: `errorFingerprint=${quoteTelemetryValue(error)} | limit 1`, ...(from ? { from } : {}), ...(to ? { to } : {}) }]
    : []);
}
