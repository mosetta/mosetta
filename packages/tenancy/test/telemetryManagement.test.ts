import type { ITelemetryAlertRule, ITelemetryDashboard } from '@mosetta/telemetry/management';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TELEMETRY_ALERT_IDS, SqlProjectTelemetryAlerts, SqlProjectTelemetryDashboards } from '../src/tenancy';
import type { ISqlDatabase } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

const rule: ITelemetryAlertRule = {
  id: 'my-rule', name: 'Errors', enabled: false, severity: 'warn', query: '| stats errors', metric: 'errors',
  operator: '>=', threshold: 5, window: '1h', targetKind: 'site', targetRef: '', mutedUntilMs: null,
};
const dashboard: ITelemetryDashboard = { id: 'id', slug: 'site-health', title: 'Site health', description: '', widgets: [], updatedAtMs: 42 };

function setup() {
  const sqlite = migrated();
  for (const id of ['one', 'two']) {
    sqlite.prepare(`INSERT INTO projects(id, subdomain, status, mode, storage_prefix, created_at)
      VALUES (?, ?, 'active', 'shared', ?, '2026-12-12T00:00:00Z')`).run(id, id, `projects/${id}`);
  }
  const database = d1Like(sqlite);
  let queries = 0;
  const counted: ISqlDatabase = {
    ...database,
    prepare: (sql) => {
      queries++;
      return database.prepare(sql);
    },
  };
  return {
    alerts: new SqlProjectTelemetryAlerts(counted),
    dashboards: new SqlProjectTelemetryDashboards(counted),
    count: () => queries,
    close: () => sqlite.close(),
  };
}

describe('project telemetry registry', () => {
  it('lists alerts and dashboards with one SQL query at both 2 and 32 rows', async () => {
    const { alerts, dashboards, count, close } = setup();
    try {
      let inserted = 0;
      for (const rows of [2, 32]) {
        for (; inserted < rows; inserted++) {
          const id = `test-${inserted}`;
          await alerts.put('one', { ...rule, id }, 0);
          await dashboards.save('one', { ...dashboard, id, slug: id });
        }
        let queryCount = count();
        expect(await alerts.list('one')).toHaveLength(rows);
        expect(count() - queryCount).toBe(1);
        queryCount = count();
        expect(await dashboards.list('one')).toHaveLength(rows);
        expect(count() - queryCount).toBe(1);
      }
      expect(await alerts.list('two')).toEqual([]);
      expect(await dashboards.list('two')).toEqual([]);
    } finally {
      close();
    }
  });

  it('enforces enabled rules, including defaults, atomically alongside revision checks', async () => {
    const { alerts, close } = setup();
    try {
      for (let index = 0; index < 10; index++) {
        expect(await alerts.put('one', { ...rule, id: `test-${index}`, enabled: true }, 0)).toMatchObject({ revision: 1 });
      }
      expect(await alerts.put('one', { ...rule, enabled: true }, 0)).toBeNull();
      expect(await alerts.put('one', { ...rule, id: DEFAULT_TELEMETRY_ALERT_IDS[0] }, 0)).toMatchObject({ revision: 1 });
      expect(await alerts.put('one', { ...rule, enabled: true }, 0)).toMatchObject({ revision: 1 });
      expect(await alerts.put('one', { ...rule, enabled: true }, 0)).toBeNull();
      expect(await alerts.get('two', rule.id)).toBeNull();
      expect(await alerts.remove('two', rule.id)).toBe(false);
      expect(await alerts.remove('one', rule.id)).toBe(true);
    } finally {
      close();
    }
  });

  it('keeps the ID on slug save and guards concurrent edits in their project', async () => {
    const { dashboards, close } = setup();
    try {
      await dashboards.save('one', dashboard);
      expect(await dashboards.save('one', { ...dashboard, id: 'other' }, true)).toBeNull();
      const saved = (await dashboards.save('one', { ...dashboard, id: 'other', title: 'Updated' }))!;
      expect(saved).toMatchObject({ id: dashboard.id, title: 'Updated', updatedAtMs: 43 });
      expect(await dashboards.update('one', dashboard, 42)).toBeNull();
      expect(await dashboards.update('two', saved, 43)).toBeNull();
      expect(await dashboards.get('one', dashboard.id)).toEqual(saved);
      expect(await dashboards.remove('two', dashboard.id)).toBe(false);
      expect(await dashboards.remove('one', dashboard.id)).toBe(true);
    } finally {
      close();
    }
  });
});
