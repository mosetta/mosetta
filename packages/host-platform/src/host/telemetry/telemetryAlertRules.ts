import { telemetryAlertQuery } from '@mosetta/telemetry/management';
import type { ITelemetryAlertDefinition, ITelemetryAlertRule } from '@mosetta/telemetry/management';
import { QUERY_MAX_LENGTH, TELEMETRY_HEALTH_WINDOWS, TelemetryQueryError } from '@mosetta/telemetry/query';
import { DEFAULT_TELEMETRY_ALERT_IDS } from '@mosetta/tenancy';
import type { IStoredTelemetryAlertRule } from '@mosetta/tenancy';
import { parseSavedMql, telemetryText } from './telemetryInput';

const ALERT_DIMENSIONS = 'route, pageId, tileBrand, tileName, tileVersion, nodeId';
const OPERATORS = ['>', '>=', '<', '<=', 'delta_pct_lt', 'delta_pct_gt'] as const;
const SEVERITIES = ['warn', 'critical'] as const;
const TARGETS = ['site', 'route', 'tile', 'palette'] as const;

export const DEFAULT_TELEMETRY_ALERTS: readonly IStoredTelemetryAlertRule[] = [
  {
    id: DEFAULT_TELEMETRY_ALERT_IDS[0], revision: 0, name: 'Tile errors and 5xx responses', enabled: true,
    query: `level=error or status>=500 | stats count by ${ALERT_DIMENSIONS} | sort count desc | limit 50 | compare prev`,
    metric: 'count', operator: '>=', threshold: 5, window: '1h',
    severity: 'critical', targetKind: 'tile', targetRef: '', mutedUntilMs: null,
  },
  {
    id: DEFAULT_TELEMETRY_ALERT_IDS[1], revision: 0, name: 'Slow Server Actions', enabled: true,
    query: `stage=action (event=action.ok or event=action.error) | stats p95(duration) by ${ALERT_DIMENSIONS} | sort p95_duration desc | limit 50 | compare prev`,
    metric: 'p95_duration', operator: '>', threshold: 2000, window: '1h',
    severity: 'warn', targetKind: 'tile', targetRef: '', mutedUntilMs: null,
  },
];

export function defaultTelemetryAlert(id: string): IStoredTelemetryAlertRule | undefined {
  return DEFAULT_TELEMETRY_ALERTS.find((rule) => rule.id === id);
}

export function publicTelemetryAlert({ revision: _revision, ...rule }: IStoredTelemetryAlertRule): ITelemetryAlertRule {
  return rule;
}

function alertOption<T extends string>(value: unknown, options: readonly T[], name: string): T {
  const found = options.find((option) => option === value);
  if (!found) throw new TelemetryQueryError(`Invalid alert ${name}`, 0);
  return found;
}

function alertMuteTime(value: unknown): number | null {
  if (value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return value;
  throw new TelemetryQueryError('Invalid alert mute expiration', 0);
}

export function readTelemetryAlert(input: Readonly<Record<string, unknown>>): ITelemetryAlertDefinition {
  const { enabled = true, severity = 'warn', threshold, targetKind = 'site', targetRef = '', mutedUntilMs = null } = input;
  if (typeof enabled !== 'boolean' || typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new TelemetryQueryError('Invalid alert enabled flag or threshold', 0);
  }
  const rule = {
    name: telemetryText(input.name, 'alert name', { max: 120 }), enabled, threshold,
    query: telemetryText(input.query, 'MQL query', { max: QUERY_MAX_LENGTH }), metric: telemetryText(input.metric, 'metric', { max: 128 }),
    operator: alertOption(input.operator, OPERATORS, 'operator'),
    window: alertOption(input.window, TELEMETRY_HEALTH_WINDOWS, 'window'),
    severity: alertOption(severity, SEVERITIES, 'severity'),
    targetKind: alertOption(targetKind, TARGETS, 'target kind'),
    targetRef: telemetryText(targetRef, 'target', { max: 256, allowEmpty: true }),
    mutedUntilMs: alertMuteTime(mutedUntilMs),
  } satisfies ITelemetryAlertDefinition;
  const { aggregate } = parseSavedMql(telemetryAlertQuery(rule));
  if (!aggregate?.metrics.some((metric) => metric.alias === rule.metric)) {
    throw new TelemetryQueryError('Alert metric must be a named aggregate in the query', 0);
  }
  if (rule.operator.startsWith('delta_pct_') && !aggregate.compare) {
    throw new TelemetryQueryError('Percent change alerts require a compare pipe', 0);
  }
  return rule;
}
