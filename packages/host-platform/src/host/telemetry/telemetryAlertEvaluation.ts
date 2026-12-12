import { telemetryAlertMatches, telemetryAlertQuery, telemetryAlertTargetFilters } from '@mosetta/telemetry/management';
import type { IActiveTelemetryAlert, ITelemetryAlertRule } from '@mosetta/telemetry/management';
import { TelemetryTimeRangeParser } from '@mosetta/telemetry/query';
import type { ITelemetryMqlBatchItem, ITelemetryMqlBatchResult } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import type { SqlProjectTelemetryAlerts } from '@mosetta/tenancy';
import { runHostTelemetryQueries } from '../hostTelemetryQuery';
import { DEFAULT_TELEMETRY_ALERTS, publicTelemetryAlert } from './telemetryAlertRules';

const ALERT_CACHE_TTL_MS = 60_000;
const ALERT_CACHE_MAX_PROJECTS = 256;
interface IAlertsCacheEntry {
  readonly expiresAt: number;
  readonly alerts: readonly IActiveTelemetryAlert[];
}

interface IAlertEvaluationInput {
  readonly projectId: string;
  readonly store: Pick<SqlProjectTelemetryAlerts, 'list'>;
  readonly reader: ITelemetryReader;
}

export async function listTelemetryAlertRules(projectId: string, store: Pick<SqlProjectTelemetryAlerts, 'list'>): Promise<readonly ITelemetryAlertRule[]> {
  const saved = await store.list(projectId);
  const known = new Set(saved.map((rule) => rule.id));
  return [...DEFAULT_TELEMETRY_ALERTS.filter(({ id }) => !known.has(id)), ...saved].map(publicTelemetryAlert);
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function comparedMetric(map: unknown, key: string): number | null {
  return map && typeof map === 'object' && Object.hasOwn(map, key)
    ? numeric((map as Readonly<Record<string, unknown>>)[key])
    : null;
}

function dimensionsFrom(row: Readonly<Record<string, unknown>>, rule: ITelemetryAlertRule): Record<string, string> {
  const values = {
    route: row.route, pageId: row.page, tileBrand: row.brand, tileName: row.tile, tileVersion: row.version, nodeId: row.node,
    ...telemetryAlertTargetFilters(rule),
  };
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1])));
}

function matchedRows(rule: ITelemetryAlertRule, rows: readonly Readonly<Record<string, unknown>>[]): readonly IActiveTelemetryAlert[] {
  return rows.flatMap((row) => {
    const value = numeric(row[rule.metric]);
    const delta = comparedMetric(row.delta, rule.metric);
    const deltaPct = comparedMetric(row.deltaPct, rule.metric);
    if (value === null || !telemetryAlertMatches(rule, value, deltaPct)) return [];

    const dimensions = dimensionsFrom(row, rule);
    const query = telemetryAlertQuery(rule, dimensions);
    const params = new URLSearchParams({ view: 'explorer', q: query, window: rule.window });
    return [{
      id: JSON.stringify([rule.id, dimensions, row._bucket ?? null]), rule, value, delta, deltaPct,
      ...dimensions, query, href: `/workbench/telemetry?${params}`,
    }];
  });
}

function alertQueries(rules: readonly ITelemetryAlertRule[], now: number): readonly ITelemetryMqlBatchItem[] {
  const to = new Date(now).toISOString();
  return rules.map((rule) => {
    const range = TelemetryTimeRangeParser.parseLastRange(rule.window, 0);
    const from = range.kind === 'relative' ? new Date(now - range.durationMs).toISOString() : undefined;
    return { id: rule.id, q: telemetryAlertQuery(rule), from, to };
  });
}

function collectActiveAlerts(rules: readonly ITelemetryAlertRule[], result: ITelemetryMqlBatchResult): readonly IActiveTelemetryAlert[] {
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  return result.results.flatMap((item) => {
    const rule = byId.get(item.id);
    if (!rule || !('dataset' in item)) return [];
    const dataset = item.dataset;
    if (dataset.kind === 'events' || dataset.kind === 'funnel') return [];
    return matchedRows(rule, dataset.rows);
  });
}

/** Short-lived observations. Do not retain a request's asynchronous I/O in the shared cache. */
export class TelemetryAlertEvaluation {
  private readonly cache = new Map<string, IAlertsCacheEntry>();

  private readonly evaluations = new Map<string, object>();

  constructor(private readonly now: () => number = Date.now) {}

  invalidate(projectId: string): void {
    this.cache.delete(projectId);
    this.evaluations.delete(projectId);
  }

  async active({ projectId, store, reader }: IAlertEvaluationInput): Promise<readonly IActiveTelemetryAlert[]> {
    const now = this.now();
    const cached = this.cache.get(projectId);
    if (cached && cached.expiresAt > now) return cached.alerts;
    const token = {};
    this.evaluations.set(projectId, token);
    try {
      const configured = await listTelemetryAlertRules(projectId, store);
      const rules = configured.filter((rule) => rule.enabled && Number(rule.mutedUntilMs) <= now);
      const result = rules.length
        ? await runHostTelemetryQueries({ projectId, reader, queries: alertQueries(rules, now) })
        : { results: [] };
      const alerts = collectActiveAlerts(rules, result);
      if (this.evaluations.get(projectId) === token && result.results.every((item) => 'dataset' in item)) {
        const expiresAt = configured.reduce((expiry, rule) => rule.enabled && rule.mutedUntilMs && rule.mutedUntilMs > now
          ? Math.min(expiry, rule.mutedUntilMs)
          : expiry, now + ALERT_CACHE_TTL_MS);
        this.cache.delete(projectId);
        if (this.cache.size === ALERT_CACHE_MAX_PROJECTS) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(projectId, { expiresAt, alerts });
      }
      return alerts;
    } finally {
      if (this.evaluations.get(projectId) === token) this.evaluations.delete(projectId);
    }
  }
}

export const telemetryAlertEvaluation = new TelemetryAlertEvaluation();
