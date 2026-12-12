import type { IAggregateResult, IPipelineResult, ITelemetryQueryResult } from '@mosetta/telemetry';
import type { ITelemetryMqlBatchItem, ITelemetryMqlQuery, TTelemetryDataset } from '@mosetta/telemetry/query';
import type {
  IActiveTelemetryAlert, ITelemetryAlertDefinition, ITelemetryAlertRule, ITelemetryDashboard, ITelemetryDashboardDefinition,
} from '@mosetta/telemetry/management';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { EditorRequestError } from '../errors';
import { telemetryStateStore } from './telemetryState';

export type TTelemetryFetch = typeof fetch;

export interface ITelemetryQueryRequest {
  readonly query: string;
  readonly signal?: AbortSignal;
}

export interface ITelemetryEventsRequest extends ITelemetryQueryRequest {
  readonly limit: number;
}

export type TMqlResult
  = | { readonly id: string; readonly dataset: TTelemetryDataset; readonly error?: never }
  | { readonly id: string; readonly dataset?: never; readonly error: { readonly code: string; readonly message: string; readonly offset?: number } };

export interface ITelemetryEmitPayload {
  readonly name: string;
  readonly stage?: string;
  readonly kind?: string;
  readonly tileBrand: string;
  readonly tileName: string;
  readonly route: string;
  readonly attrs: Readonly<Record<string, unknown>>;
}

/**
 * HTTP client for host telemetry endpoints (`/schema`, `/pipeline`, `/query`, `/aggregate`, `/emit`, `/tail`).
 * Normalizes failed responses into typed `EditorRequestError` instances.
 */
export class TelemetryClient {
  constructor(
    private readonly endpoint: string,
    private readonly fetchImpl: TTelemetryFetch = (...args) => fetch(...args),
  ) {}

  /** Parse error body returned by host telemetry routes (including 400 INVALID_QUERY). */
  static async readErrorMessage(res: Response, fallback: string): Promise<string> {
    try {
      const body = (await res.json()) as { error?: { message?: string; offset?: number } };
      if (body?.error?.message) {
        return typeof body.error.offset === 'number'
          ? `${body.error.message} (at char ${body.error.offset + 1})`
          : body.error.message;
      }
    } catch {
      // fallback: response body is not valid JSON; use status code fallback message.
    }
    return `${fallback} (${res.status})`;
  }

  /** Fetch the declared telemetry schema catalog for the current project. */
  async fetchSchema(signal?: AbortSignal): Promise<IProjectTelemetryCatalog> {
    return this.requestJson<IProjectTelemetryCatalog>(
      `${this.endpoint}/schema`,
      { credentials: 'include', signal },
      'Telemetry schema request failed',
    );
  }

  async fetchQuery(query: ITelemetryMqlQuery, signal?: AbortSignal): Promise<TTelemetryDataset> {
    return this.fetchMql(query, signal);
  }

  async fetchBatch(queries: readonly ITelemetryMqlBatchItem[], signal?: AbortSignal): Promise<readonly TMqlResult[]> {
    const batch = await this.fetchMql<{ readonly results: readonly TMqlResult[] }>({ queries }, signal);
    return batch.results;
  }

  async activeAlerts(signal?: AbortSignal): Promise<readonly IActiveTelemetryAlert[]> {
    return (await this.get<{ alerts: readonly IActiveTelemetryAlert[] }>('/alerts/active', signal)).alerts;
  }

  async alertRules(signal?: AbortSignal): Promise<readonly ITelemetryAlertRule[]> {
    return (await this.get<{ alerts: readonly ITelemetryAlertRule[] }>('/alerts', signal)).alerts;
  }

  saveAlert(definition: Partial<ITelemetryAlertDefinition>, id?: string): Promise<ITelemetryAlertRule> {
    return this.mutate('alerts', { method: id ? 'PATCH' : 'POST', id, value: definition });
  }

  deleteAlert(id: string): Promise<void> {
    return this.mutate('alerts', { method: 'DELETE', id });
  }

  async dashboards(signal?: AbortSignal): Promise<readonly ITelemetryDashboard[]> {
    return (await this.get<{ dashboards: readonly ITelemetryDashboard[] }>('/dashboards', signal)).dashboards;
  }

  saveDashboard(definition: ITelemetryDashboardDefinition, id?: string, updatedAtMs?: number): Promise<ITelemetryDashboard> {
    return this.mutate('dashboards', {
      method: id ? 'PATCH' : 'POST', id, value: { ...definition, updatedAtMs },
      headers: id ? undefined : { 'if-none-match': '*' },
    });
  }

  deleteDashboard(id: string): Promise<void> {
    return this.mutate('dashboards', { method: 'DELETE', id });
  }

  /** Fetch pipeline stage counts, edges, and top-level KPI metrics. */
  async fetchPipeline(options: ITelemetryQueryRequest): Promise<IPipelineResult> {
    const params = this.buildQueryParams(options.query);
    return this.requestJson<IPipelineResult>(
      `${this.endpoint}/pipeline?${params.toString()}`,
      { signal: options.signal },
      'Pipeline load failed',
    );
  }

  /** Fetch paginated telemetry events matching a query. */
  async fetchEvents(options: ITelemetryEventsRequest): Promise<ITelemetryQueryResult> {
    const params = this.buildQueryParams(options.query);
    params.set('limit', String(options.limit));
    return this.requestJson<ITelemetryQueryResult>(
      `${this.endpoint}/query?${params.toString()}`,
      { signal: options.signal },
      'Events query failed',
    );
  }

  /** Fetch aggregated metrics or timeseries rows for a pipe query. */
  async fetchAggregate(options: ITelemetryQueryRequest): Promise<IAggregateResult> {
    const params = this.buildQueryParams(options.query, true);
    return this.requestJson<IAggregateResult>(
      `${this.endpoint}/aggregate?${params.toString()}`,
      { signal: options.signal },
      'Aggregate query failed',
    );
  }

  /** Emit a best-effort editor telemetry event without disrupting user interaction. */
  async emitEvent(payload: ITelemetryEmitPayload): Promise<void> {
    try {
      await this.fetchImpl(`${this.endpoint}/emit`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // safe: best-effort editor telemetry must never disrupt query execution.
    }
  }

  /** Build the Server-Sent Events live tail URL for a given query string. */
  tailUrl(query: string): string {
    const tailParams = new URLSearchParams();
    if (query.trim()) tailParams.set('q', query.trim());
    const qs = tailParams.toString();
    return qs ? `${this.endpoint}/tail?${qs}` : `${this.endpoint}/tail`;
  }

  private buildQueryParams(query: string, alwaysIncludeQuery = false): URLSearchParams {
    const params = new URLSearchParams();
    const from = telemetryStateStore.defaultFromFor(query);
    if (from) params.set('from', from);
    if (alwaysIncludeQuery) params.set('q', query);
    else if (query.trim()) params.set('q', query.trim());
    return params;
  }

  private fetchMql<T>(body: ITelemetryMqlQuery | { readonly queries: readonly ITelemetryMqlBatchItem[] }, signal?: AbortSignal): Promise<T> {
    return this.requestJson(`${this.endpoint}/query`, {
      method: 'POST', credentials: 'include', signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, 'Telemetry query failed');
  }

  private get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.requestJson(`${this.endpoint}${path}`, { credentials: 'include', signal }, 'Telemetry request failed');
  }

  private mutate<T>(resource: 'alerts' | 'dashboards', { method, id, value, headers }: {
    readonly method: 'POST' | 'PATCH' | 'DELETE';
    readonly id?: string;
    readonly value?: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  }): Promise<T> {
    const body = value === undefined ? undefined : JSON.stringify(value);
    return this.requestJson(`${this.endpoint}/${resource}${id ? `/${encodeURIComponent(id)}` : ''}`, {
      method, credentials: 'include', body,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    }, 'Telemetry change failed');
  }

  private async requestJson<T>(url: string, init: RequestInit, fallbackError: string): Promise<T> {
    const res = await this.fetchImpl(url, init);
    if (!res.ok) {
      const message = await TelemetryClient.readErrorMessage(res, fallbackError);
      throw new EditorRequestError(message, res.status);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
}
