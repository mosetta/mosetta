import type { ITelemetryDashboard, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import type { ISqlDatabase } from '../sql/database';

type TTelemetryDashboardRow = Omit<ITelemetryDashboard, 'widgets'> & { readonly widgetsJson: string };

const DASHBOARD_FIELDS = 'id, slug, title, description, widgets_json AS widgetsJson, updated_at_ms AS updatedAtMs';

function dashboardFromRow({ widgetsJson, ...fields }: TTelemetryDashboardRow): ITelemetryDashboard {
  return { ...fields, widgets: JSON.parse(widgetsJson) as ITelemetryDashboardWidget[] };
}

/** Registry persistence for project-bound telemetry dashboards. */
export class SqlProjectTelemetryDashboards {
  constructor(private readonly db: ISqlDatabase) {}

  async list(projectId: string): Promise<readonly ITelemetryDashboard[]> {
    const { results } = await this.db.prepare(`SELECT ${DASHBOARD_FIELDS}
      FROM project_telemetry_dashboards WHERE project_id = ? ORDER BY updated_at_ms DESC, id`)
      .bind(projectId).all<TTelemetryDashboardRow>();
    return results.map(dashboardFromRow);
  }

  async get(projectId: string, id: string): Promise<ITelemetryDashboard | null> {
    const row = await this.db.prepare(`SELECT ${DASHBOARD_FIELDS}
      FROM project_telemetry_dashboards WHERE project_id = ? AND id = ?`)
      .bind(projectId, id).first<TTelemetryDashboardRow>();
    return row && dashboardFromRow(row);
  }

  async save(projectId: string, dashboard: ITelemetryDashboard, createOnly = false): Promise<ITelemetryDashboard | null> {
    const onConflict = createOnly ? 'DO NOTHING' : `DO UPDATE SET title = excluded.title, description = excluded.description,
      widgets_json = excluded.widgets_json, updated_at_ms = MAX(excluded.updated_at_ms, project_telemetry_dashboards.updated_at_ms + 1)`;
    const row = await this.db.prepare(`INSERT INTO project_telemetry_dashboards (
      project_id, id, slug, title, description, widgets_json, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (project_id, slug) ${onConflict}
    RETURNING ${DASHBOARD_FIELDS}`)
      .bind(projectId, dashboard.id, dashboard.slug, dashboard.title, dashboard.description,
        JSON.stringify(dashboard.widgets), dashboard.updatedAtMs)
      .first<TTelemetryDashboardRow>();
    return row && dashboardFromRow(row);
  }

  async update(projectId: string, dashboard: ITelemetryDashboard, expectedUpdatedAtMs: number): Promise<ITelemetryDashboard | null> {
    const row = await this.db.prepare(`UPDATE project_telemetry_dashboards SET
      slug = ?, title = ?, description = ?, widgets_json = ?, updated_at_ms = MAX(?, updated_at_ms + 1)
    WHERE project_id = ? AND id = ? AND updated_at_ms = ? RETURNING ${DASHBOARD_FIELDS}`)
      .bind(dashboard.slug, dashboard.title, dashboard.description, JSON.stringify(dashboard.widgets),
        dashboard.updatedAtMs, projectId, dashboard.id, expectedUpdatedAtMs)
      .first<TTelemetryDashboardRow>();
    return row && dashboardFromRow(row);
  }

  async remove(projectId: string, id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM project_telemetry_dashboards WHERE project_id = ? AND id = ?').bind(projectId, id).run();
    return Boolean(result.meta.changes);
  }
}
