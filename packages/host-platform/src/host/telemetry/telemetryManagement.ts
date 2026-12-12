import type { ITelemetryDashboardDefinition, ITelemetryDashboardWidget } from '@mosetta/telemetry/management';
import { QUERY_MAX_BATCH_SIZE, QUERY_MAX_LENGTH, TelemetryQueryError } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { SqlProjectTelemetryAlerts, SqlProjectTelemetryDashboards } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { listTelemetryAlertRules, telemetryAlertEvaluation } from './telemetryAlertEvaluation';
import { defaultTelemetryAlert, publicTelemetryAlert, readTelemetryAlert } from './telemetryAlertRules';
import {
  parseSavedMql, readTelemetryRecord, TELEMETRY_JSON_HEADERS, telemetryError, telemetryJson, telemetryRecord, telemetryText,
} from './telemetryInput';

export interface ITelemetryManagementStores {
  readonly alerts: SqlProjectTelemetryAlerts;
  readonly dashboards: SqlProjectTelemetryDashboards;
}

export function telemetryManagementOf(db: ISqlDatabase | null): ITelemetryManagementStores | null {
  return db ? { alerts: new SqlProjectTelemetryAlerts(db), dashboards: new SqlProjectTelemetryDashboards(db) } : null;
}

function readWidget(value: unknown): ITelemetryDashboardWidget {
  const input = telemetryRecord(value);
  const id = telemetryText(input.id, 'widget ID', { max: 64 });
  const { viz, span } = input;
  if (!/^[\w-]+$/.test(id) || (viz !== 'kpi' && viz !== 'timeseries' && viz !== 'table' && viz !== 'funnel')
    || (span !== undefined && span !== 1 && span !== 2)) {
    throw new TelemetryQueryError('Invalid dashboard widget settings', 0);
  }
  const query = telemetryText(input.query, 'widget query', { max: QUERY_MAX_LENGTH, allowEmpty: true });
  parseSavedMql(query);
  return { id, title: telemetryText(input.title, 'widget title', { max: 120 }), viz, query, ...(span ? { span } : {}) };
}

function readDashboard(input: Readonly<Record<string, unknown>>): ITelemetryDashboardDefinition {
  const slug = telemetryText(input.slug, 'dashboard slug', { max: 80 });
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new TelemetryQueryError('Dashboard slug must contain lowercase letters, digits and hyphens', 0);
  }
  if (!Array.isArray(input.widgets) || input.widgets.length > QUERY_MAX_BATCH_SIZE) {
    throw new TelemetryQueryError(`A dashboard accepts up to ${QUERY_MAX_BATCH_SIZE} widgets`, 0);
  }
  const widgets = input.widgets.map(readWidget);
  if (new Set(widgets.map(({ id }) => id)).size !== widgets.length) {
    throw new TelemetryQueryError('Dashboard widget IDs must be unique', 0);
  }
  return {
    slug, widgets, title: telemetryText(input.title, 'dashboard title', { max: 120 }),
    description: telemetryText(input.description ?? '', 'dashboard description', { max: 500, allowEmpty: true }),
  };
}

interface ITelemetryManagementContext {
  readonly projectId: string;
  readonly reader: ITelemetryReader;
  readonly stores: ITelemetryManagementStores;
  readonly canManage: boolean;
}

const deleted = (): Response => new Response(null, { status: 204, headers: TELEMETRY_JSON_HEADERS });
const missing = (): Response => telemetryError(404, 'NOT_FOUND', 'No such telemetry record');
const invalidMethod = (): Response => telemetryError(405, 'METHOD_NOT_ALLOWED', 'This method is unavailable');
const alertConflict = (): Response => telemetryError(409, 'ALERT_CONFLICT', 'The rule changed or the project already has 12 enabled rules');
const dashboardConflict = (): Response => telemetryError(409, 'DASHBOARD_CONFLICT', 'The dashboard was changed');
const dashboardSlugInUse = (): Response => telemetryError(409, 'DASHBOARD_SLUG_IN_USE', 'That dashboard slug is already in use');

function invalidateAlert(projectId: string, response: Response): Response {
  telemetryAlertEvaluation.invalidate(projectId);
  return response;
}

async function editAlert(request: Request, context: ITelemetryManagementContext, id?: string): Promise<Response> {
  const { projectId, stores: { alerts: store } } = context;
  const existing = id ? await store.get(projectId, id) ?? defaultTelemetryAlert(id) : undefined;
  if (id && !existing) return missing();
  const definition = readTelemetryAlert({ ...existing, ...await readTelemetryRecord(request, 8 * 1024) });
  const saved = await store.put(projectId, { ...definition, id: id ?? crypto.randomUUID() }, existing?.revision ?? 0);
  return saved ? invalidateAlert(projectId, telemetryJson(publicTelemetryAlert(saved), id ? 200 : 201)) : alertConflict();
}

async function removeAlert(projectId: string, store: SqlProjectTelemetryAlerts, id: string): Promise<Response> {
  const fallback = defaultTelemetryAlert(id);
  if (!fallback) return await store.remove(projectId, id) ? invalidateAlert(projectId, deleted()) : missing();
  // Persist deletion of a built-in as a disabled override so the virtual default cannot reappear.
  const current = await store.get(projectId, id) ?? fallback;
  const saved = await store.put(projectId, { ...current, enabled: false }, current.revision);
  return saved ? invalidateAlert(projectId, deleted()) : alertConflict();
}

async function handleAlerts(request: Request, context: ITelemetryManagementContext, id?: string): Promise<Response> {
  const { projectId, reader, stores } = context;
  const store = stores.alerts;
  if (id === 'active') {
    if (request.method !== 'GET') return invalidMethod();
    return telemetryJson({ alerts: await telemetryAlertEvaluation.active({ projectId, reader, store }) });
  }
  if (!id && request.method === 'GET') return telemetryJson({ alerts: await listTelemetryAlertRules(projectId, store) });
  if (!id && request.method === 'POST') return editAlert(request, context);
  if (id && request.method === 'PATCH') return editAlert(request, context, id);
  if (id && request.method === 'DELETE') return removeAlert(projectId, store, id);
  return invalidMethod();
}

async function editDashboard(request: Request, context: ITelemetryManagementContext, id?: string): Promise<Response> {
  const { projectId, stores: { dashboards } } = context;
  const existing = id ? await dashboards.get(projectId, id) : null;
  if (id && !existing) return missing();
  const body = await readTelemetryRecord(request, 96 * 1024);
  if (existing && body.updatedAtMs !== undefined && body.updatedAtMs !== existing.updatedAtMs) return dashboardConflict();
  const definition = readDashboard({ ...existing, ...body });
  const dashboard = { ...definition, id: id ?? crypto.randomUUID(), updatedAtMs: Date.now() };
  if (!existing) {
    const createOnly = request.headers.get('if-none-match') === '*';
    const saved = await dashboards.save(projectId, dashboard, createOnly);
    return saved ? telemetryJson(saved, createOnly ? 201 : 200) : dashboardSlugInUse();
  }
  const saved = await dashboards.update(projectId, dashboard, existing.updatedAtMs);
  return saved ? telemetryJson(saved) : dashboardConflict();
}

async function handleDashboards(request: Request, context: ITelemetryManagementContext, id?: string): Promise<Response> {
  const { projectId, stores: { dashboards } } = context;
  if (!id && request.method === 'GET') return telemetryJson({ dashboards: await dashboards.list(projectId) });
  if (id && request.method === 'DELETE') return await dashboards.remove(projectId, id) ? deleted() : missing();
  if ((!id && request.method === 'POST') || (id && request.method === 'PATCH')) return editDashboard(request, context, id);
  return invalidMethod();
}

export function handlesTelemetryManagement(path: string): boolean {
  return /^\/(?:alerts|dashboards)(?:\/|$)/.test(path);
}

export async function handleTelemetryManagement(
  path: string, request: Request, context: Omit<ITelemetryManagementContext, 'stores'> & { readonly stores?: ITelemetryManagementStores | null },
): Promise<Response> {
  const [, resource, id, ...extra] = path.split('/');
  if (extra.length || (id !== undefined && !/^[\w-]+$/.test(id))) return missing();
  if (!context.stores) return telemetryError(503, 'TELEMETRY_MANAGEMENT_UNAVAILABLE', 'No telemetry registry is configured');
  if (request.method !== 'GET' && !context.canManage) {
    return telemetryError(403, 'FORBIDDEN', 'Project-wide content editing required');
  }
  const bound = { ...context, stores: context.stores };
  try {
    return resource === 'alerts' ? await handleAlerts(request, bound, id) : await handleDashboards(request, bound, id);
  } catch (error) {
    if (error instanceof TelemetryQueryError) throw error;
    if (resource === 'dashboards' && error instanceof Error && /unique constraint/i.test(error.message)) {
      return dashboardSlugInUse();
    }
    return telemetryError(502, 'TELEMETRY_BACKEND_ERROR', 'The telemetry registry request failed');
  }
}
