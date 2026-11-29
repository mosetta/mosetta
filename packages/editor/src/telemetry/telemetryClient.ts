import type { IAggregateResult, IPipelineResult, ITelemetryQueryResult } from '@mosetta/telemetry';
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

  private async requestJson<T>(url: string, init: RequestInit, fallbackError: string): Promise<T> {
    const res = await this.fetchImpl(url, init);
    if (!res.ok) {
      const message = await TelemetryClient.readErrorMessage(res, fallbackError);
      throw new EditorRequestError(message, res.status);
    }
    return (await res.json()) as T;
  }
}
