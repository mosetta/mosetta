import { TelemetryQueryLimitError, TelemetryStorageError } from './errors';

export interface IClickHouseHttpConfig {
  readonly url: string;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
  readonly fetchImpl?: typeof fetch;
}

interface IClickHouseExecOptions {
  readonly sql: string;
  readonly params?: Record<string, string>;
  readonly body?: string | Uint8Array;
  readonly extraHeaders?: Record<string, string>;
  readonly extraQuery?: Record<string, string>;
  readonly databaseOverride?: string;
  readonly mqlSignal?: AbortSignal;
}

const MQL_CLICKHOUSE_SETTINGS: Readonly<Record<string, string>> = {
  max_execution_time: '3',
  max_memory_usage: String(48 * 1024 * 1024),
  max_rows_to_read: '5000000',
  max_bytes_before_external_group_by: String(12 * 1024 * 1024),
  max_bytes_before_external_sort: String(12 * 1024 * 1024),
  max_threads: '2',
  cancel_http_readonly_queries_on_client_close: '1',
  wait_end_of_query: '1',
};

const CLICKHOUSE_LIMIT_ERROR = /\((?:TIMEOUT_EXCEEDED|MEMORY_LIMIT_EXCEEDED|TOO_MANY_ROWS|TOO_MANY_ROWS_OR_BYTES|TOO_MANY_BYTES|LIMIT_EXCEEDED|QUERY_WAS_CANCELLED)\)/;

/** Transport and resource settings shared by telemetry's ClickHouse reads and writes. */
export class ClickHouseTelemetryClient {
  private readonly config: IClickHouseHttpConfig;

  private readonly fetchImpl: typeof fetch;

  constructor(config: IClickHouseHttpConfig) {
    this.config = config;
    this.fetchImpl = (config.fetchImpl ?? fetch).bind(globalThis);
  }

  async execText(options: IClickHouseExecOptions): Promise<string> {
    const url = new URL(`${this.config.url.replace(/\/+$/, '')}/`);
    url.searchParams.set('database', options.databaseOverride ?? this.config.database ?? 'default');
    const settings = options.mqlSignal ? MQL_CLICKHOUSE_SETTINGS : {};
    for (const [key, value] of Object.entries({ ...options.extraQuery, ...settings })) url.searchParams.set(key, value);
    for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(`param_${key}`, value);
    if (options.body !== undefined) url.searchParams.set('query', options.sql);

    const headers = { ...options.extraHeaders };
    if (this.config.username) headers['X-ClickHouse-User'] = this.config.username;
    if (this.config.password) headers['X-ClickHouse-Key'] = this.config.password;
    const response = await this.fetchImpl(url.toString(), {
      method: 'POST',
      headers,
      body: options.body !== undefined ? options.body as BodyInit : options.sql,
      signal: options.mqlSignal,
    });
    const text = await response.text();
    if (!response.ok) {
      if (options.mqlSignal && CLICKHOUSE_LIMIT_ERROR.test(text)) throw new TelemetryQueryLimitError();
      throw TelemetryStorageError.clickhouseHttp(response.status, text);
    }
    return text;
  }

  async queryJson<T>(sql: string, params: Record<string, string> = {}, mqlSignal?: AbortSignal): Promise<T[]> {
    const raw = await this.execText({ sql: `${sql} FORMAT JSONEachRow`, params, mqlSignal });
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    return lines.map((line) => JSON.parse(line) as T);
  }
}
