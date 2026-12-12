import type { ITelemetryAlertRule } from '@mosetta/telemetry/management';
import type { ISqlDatabase } from '../sql/database';

export const DEFAULT_TELEMETRY_ALERT_IDS = ['tile-errors', 'slow-actions'] as const;
export const MAX_ENABLED_TELEMETRY_ALERTS = 12;

export interface IStoredTelemetryAlertRule extends ITelemetryAlertRule {
  readonly revision: number;
}

type TTelemetryAlertRow = Omit<IStoredTelemetryAlertRule, 'enabled'> & { readonly enabled: 0 | 1 };

const ALERT_FIELDS = `id, name, enabled, severity, query, metric, operator, threshold, window,
  target_kind AS targetKind, target_ref AS targetRef, muted_until_ms AS mutedUntilMs, revision`;

function alertFromRow(row: TTelemetryAlertRow): IStoredTelemetryAlertRule {
  return { ...row, enabled: row.enabled === 1 };
}

/** Registry persistence for project-bound telemetry alert rules. */
export class SqlProjectTelemetryAlerts {
  constructor(private readonly db: ISqlDatabase) {}

  async list(projectId: string): Promise<readonly IStoredTelemetryAlertRule[]> {
    const { results } = await this.db.prepare(`SELECT ${ALERT_FIELDS}
      FROM project_telemetry_alerts WHERE project_id = ? ORDER BY name, id`)
      .bind(projectId).all<TTelemetryAlertRow>();
    return results.map(alertFromRow);
  }

  async get(projectId: string, id: string): Promise<IStoredTelemetryAlertRule | null> {
    const row = await this.db.prepare(`SELECT ${ALERT_FIELDS}
      FROM project_telemetry_alerts WHERE project_id = ? AND id = ?`)
      .bind(projectId, id).first<TTelemetryAlertRow>();
    return row && alertFromRow(row);
  }

  async put(projectId: string, rule: ITelemetryAlertRule, expectedRevision: number): Promise<IStoredTelemetryAlertRule | null> {
    // Default rules count until overridden. The same statement enforces the limit and the revision.
    const [errorsId, actionsId] = DEFAULT_TELEMETRY_ALERT_IDS;
    const row = await this.db.prepare(`WITH other_rules AS (
      SELECT id, enabled FROM project_telemetry_alerts WHERE project_id = ?1 AND id <> ?2
    )
    INSERT INTO project_telemetry_alerts (
      project_id, id, name, enabled, severity, query, metric, operator, threshold,
      window, target_kind, target_ref, muted_until_ms, revision
    )
    SELECT ?1, ?2, ?, ?4, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?14 + 1
    WHERE COALESCE((SELECT revision FROM project_telemetry_alerts WHERE project_id = ?1 AND id = ?2), 0) = ?14
      AND (?4 = 0 OR (
        SELECT COALESCE(SUM(enabled), 0) + (?2 <> ?15) + (?2 <> ?16)
          - COUNT(CASE WHEN id IN (?15, ?16) THEN 1 END) FROM other_rules
      ) < ?17)
    ON CONFLICT (project_id, id) DO UPDATE SET
      name = excluded.name, enabled = excluded.enabled, severity = excluded.severity,
      query = excluded.query, metric = excluded.metric, operator = excluded.operator,
      threshold = excluded.threshold, window = excluded.window, target_kind = excluded.target_kind,
      target_ref = excluded.target_ref, muted_until_ms = excluded.muted_until_ms, revision = excluded.revision
    RETURNING ${ALERT_FIELDS}`)
      .bind(projectId, rule.id, rule.name, Number(rule.enabled), rule.severity, rule.query, rule.metric,
        rule.operator, rule.threshold, rule.window, rule.targetKind, rule.targetRef, rule.mutedUntilMs,
        expectedRevision, errorsId, actionsId, MAX_ENABLED_TELEMETRY_ALERTS)
      .first<TTelemetryAlertRow>();
    return row && alertFromRow(row);
  }

  async remove(projectId: string, id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM project_telemetry_alerts WHERE project_id = ? AND id = ?').bind(projectId, id).run();
    return Boolean(result.meta.changes);
  }
}
