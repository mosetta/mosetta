import { TelemetryQueryError } from './errors';
import { quoteTelemetryValue } from './queryHealth';
import { TelemetryTimeRangeParser } from './queryTimeRange';

export const TELEMETRY_MANAGE_PERMISSION = '@mosetta/editor.telemetry.manage';

export type TTelemetryAlertSeverity = 'warn' | 'critical';
export type TTelemetryAlertOperator = '>' | '>=' | '<' | '<=' | 'delta_pct_lt' | 'delta_pct_gt';
export type TTelemetryAlertTarget = 'site' | 'route' | 'tile' | 'palette';

export interface ITelemetryAlertDefinition {
  readonly name: string;
  readonly enabled: boolean;
  readonly severity: TTelemetryAlertSeverity;
  readonly query: string;
  readonly metric: string;
  readonly operator: TTelemetryAlertOperator;
  readonly threshold: number;
  readonly window: string;
  readonly targetKind: TTelemetryAlertTarget;
  readonly targetRef: string;
  readonly mutedUntilMs: number | null;
}

export interface ITelemetryAlertRule extends ITelemetryAlertDefinition {
  readonly id: string;
}

interface IAlertDimensions {
  readonly route?: string;
  readonly pageId?: string;
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly nodeId?: string;
}

export interface IActiveTelemetryAlert extends IAlertDimensions {
  readonly id: string;
  readonly rule: ITelemetryAlertRule;
  readonly value: number;
  readonly delta: number | null;
  readonly deltaPct: number | null;
  readonly query: string;
  readonly href: string;
}

export type TTelemetryWidgetView = 'kpi' | 'timeseries' | 'table' | 'funnel';

export interface ITelemetryDashboardWidget {
  readonly id: string;
  readonly title: string;
  readonly viz: TTelemetryWidgetView;
  readonly query: string;
  readonly span?: 1 | 2;
}

export interface ITelemetryDashboardDefinition {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly widgets: readonly ITelemetryDashboardWidget[];
}

export interface ITelemetryDashboard extends ITelemetryDashboardDefinition {
  readonly id: string;
  readonly updatedAtMs: number;
}

export function telemetryAlertTargetFilters(rule: ITelemetryAlertDefinition): Readonly<Record<string, string>> {
  const ref = rule.targetRef;
  if (!ref || rule.targetKind === 'site') return {};
  if (rule.targetKind === 'route') {
    if (!ref.startsWith('/')) throw new TelemetryQueryError('A route target must start with /', 0);
    return { route: ref };
  }
  const split = ref.lastIndexOf('@');
  if (rule.targetKind === 'palette') {
    if (split <= 0 || !ref.slice(split + 1)) throw new TelemetryQueryError('A palette target requires a brand and version', 0);
    return { tileBrand: ref.slice(0, split), tileVersion: ref.slice(split + 1) };
  }
  if (split <= 0) return { nodeId: ref };
  const separator = ref.lastIndexOf('/', split);
  if (separator <= 0 || separator === split - 1 || split === ref.length - 1) {
    throw new TelemetryQueryError('A tile target requires a node ID or brand/tile@version', 0);
  }
  return { tileBrand: ref.slice(0, separator), tileName: ref.slice(separator + 1, split), tileVersion: ref.slice(split + 1) };
}

export function telemetryAlertQuery(rule: ITelemetryAlertDefinition, extra: Readonly<Record<string, string>> = {}): string {
  const terms = Object.entries({ ...telemetryAlertTargetFilters(rule), ...extra })
    .map(([field, value]) => `${field}=${quoteTelemetryValue(value)}`);
  if (!terms.length) return rule.query;
  const { filter, pipe } = TelemetryTimeRangeParser.splitPipe(rule.query);
  return [filter ? `(${filter})` : '', ...terms, pipe].filter(Boolean).join(' ');
}

const MOTION = {
  '>': (value: number, threshold: number) => value > threshold,
  '>=': (value: number, threshold: number) => value >= threshold,
  '<': (value: number, threshold: number) => value < threshold,
  '<=': (value: number, threshold: number) => value <= threshold,
  delta_pct_lt: (value: number, threshold: number) => value < threshold,
  delta_pct_gt: (value: number, threshold: number) => value > threshold,
} satisfies Record<TTelemetryAlertOperator, (value: number, threshold: number) => boolean>;

/** Evaluate a threshold against the current metric or its percent change. */
export function telemetryAlertMatches(
  rule: Pick<ITelemetryAlertDefinition, 'operator' | 'threshold'>, current: number | null, deltaPct: number | null,
): boolean {
  const compared = rule.operator.startsWith('delta_pct_') ? deltaPct : current;
  return compared !== null && Number.isFinite(compared) && MOTION[rule.operator](compared, rule.threshold);
}
