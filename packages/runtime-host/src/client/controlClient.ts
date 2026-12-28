import { Errors } from '@mosetta/core';
import { RuntimeHostError } from '../errors/runtimeHostError';
import type {
  IRuntimeCacheInvalidation,
  IRuntimeLogEntry,
  IRuntimeLogsOptions,
  IRuntimeModuleDeploy,
  IRuntimeModuleDeployResult,
  IRuntimeModuleEvict,
  IRuntimeModuleEvictResult,
  IRuntimeRouteRegistration,
  IRuntimeSecretInput,
  IRuntimeSqlMigrateResult,
  IRuntimeSqlMigration,
  IRuntimeStatus,
  IRuntimeStoragePut,
} from '../types/runtimeTypes';

export const CONTROL_API_PREFIX = '/__mosetta_rt_control__';

export interface IRuntimeControlClientOptions {
  readonly internalUrl: string;
  readonly controlToken: string;
  readonly fetchImpl?: typeof fetch;
}

function parseLogLine(line: string, isSse: boolean): IRuntimeLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (isSse) {
    if (!trimmed.startsWith('data:')) return null;
    const payload = trimmed.slice(5).trim();
    if (!payload) return null;
    return JSON.parse(payload) as IRuntimeLogEntry;
  }
  return JSON.parse(trimmed) as IRuntimeLogEntry;
}

async function* iterateLogStream(
  body: ReadableStream<Uint8Array>,
  isSse: boolean,
): AsyncIterable<IRuntimeLogEntry> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const entry = parseLogLine(line, isSse);
        if (entry) yield entry;
      }
    }
    const tail = buffer + decoder.decode();
    if (tail.trim()) {
      const entry = parseLogLine(tail, isSse);
      if (entry) yield entry;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Pure HTTP client for the `mosetta-rt` loopback Control Plane API (`/__mosetta_rt_control__/*`).
 * Never proxies data-plane HTTP/SQL/S3 traffic.
 */
export class RuntimeControlClient {
  private readonly baseUrl: string;

  private readonly token: string;

  private readonly fetchImpl: typeof fetch;

  constructor(options: IRuntimeControlClientOptions) {
    this.baseUrl = options.internalUrl.replace(/\/+$/, '');
    this.token = options.controlToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  status(): Promise<IRuntimeStatus> {
    return this.requestJson<IRuntimeStatus>('GET', '/status');
  }

  async deployModule(spec: IRuntimeModuleDeploy): Promise<IRuntimeModuleDeployResult> {
    // Older binaries ignore unknown fields. Reject an unsupported isolation request before publishing.
    if (spec.contextPolicy === 'isolated' && !(await this.status()).contextPolicies?.includes('isolated')) {
      throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Runtime does not support isolated JS contexts');
    }
    const result = await this.requestJson<IRuntimeModuleDeployResult>('POST', '/modules/deploy', spec);
    if (spec.contextPolicy === 'isolated' && result.contextPolicy !== 'isolated') {
      throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Runtime did not confirm JS context isolation');
    }
    return result;
  }

  evictModule(spec: IRuntimeModuleEvict): Promise<IRuntimeModuleEvictResult> {
    return this.requestJson<IRuntimeModuleEvictResult>('POST', '/modules/evict', spec);
  }

  registerRoute(route: IRuntimeRouteRegistration): Promise<{ readonly ok: boolean; readonly host: string }> {
    return this.requestJson<{ readonly ok: boolean; readonly host: string }>('POST', '/routes/register', route);
  }

  invalidateCache(spec: IRuntimeCacheInvalidation = {}): Promise<{ readonly ok: boolean; readonly scope: string }> {
    return this.requestJson<{ readonly ok: boolean; readonly scope: string }>(
      'POST',
      '/cache/invalidate',
      { scope: spec.scope ?? 'all', ...spec },
    );
  }

  setSecret(secret: IRuntimeSecretInput): Promise<{ readonly ok: boolean }> {
    return this.requestJson<{ readonly ok: boolean }>('POST', '/secrets/set', secret);
  }

  putObject(object: IRuntimeStoragePut): Promise<{ readonly ok: boolean; readonly size: number; readonly etag?: string }> {
    return this.requestJson<{ readonly ok: boolean; readonly size: number; readonly etag?: string }>(
      'POST',
      '/storage/put',
      object,
    );
  }

  migrateSql(
    namespace: string,
    migrations: readonly IRuntimeSqlMigration[],
  ): Promise<IRuntimeSqlMigrateResult> {
    return this.requestJson<IRuntimeSqlMigrateResult>('POST', '/sql/migrate', { namespace, migrations });
  }

  shutdown(): Promise<{ readonly ok: boolean; readonly shuttingDown: boolean }> {
    return this.requestJson<{ readonly ok: boolean; readonly shuttingDown: boolean }>('POST', '/shutdown', {});
  }

  async *logs(options: IRuntimeLogsOptions = {}): AsyncIterable<IRuntimeLogEntry> {
    const format = options.format ?? 'ndjson';
    const follow = options.follow ?? false;
    const query = `format=${encodeURIComponent(format)}&follow=${follow ? '1' : '0'}`;
    const url = `${this.baseUrl}${CONTROL_API_PREFIX}/logs?${query}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: format === 'sse' ? 'text/event-stream' : 'application/x-ndjson',
    };
    let resp: Response;
    try {
      resp = await this.fetchImpl(url, { method: 'GET', headers, signal: options.signal });
    } catch (caught) {
      throw new RuntimeHostError('CONTROL_HTTP_ERROR', `Control logs request failed: ${Errors.toError(caught).message}`, {
        parentError: Errors.toError(caught),
      });
    }
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      throw new RuntimeHostError('CONTROL_HTTP_ERROR', `Control logs returned HTTP ${resp.status}: ${detail}`, {
        status: resp.status,
      });
    }
    if (!resp.body) return;
    yield* iterateLogStream(resp.body, format === 'sse');
  }

  private async requestJson<TResult>(
    method: 'GET' | 'POST',
    subpath: string,
    body?: unknown,
  ): Promise<TResult> {
    const url = `${this.baseUrl}${CONTROL_API_PREFIX}${subpath}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let resp: Response;
    try {
      resp = await this.fetchImpl(url, { method, headers, body: payload });
    } catch (caught) {
      const cause = Errors.toError(caught);
      throw new RuntimeHostError('CONTROL_HTTP_ERROR', `Control API ${method} ${subpath} failed: ${cause.message}`, {
        parentError: cause,
      });
    }

    const rawText = await resp.text();
    let parsed: unknown = null;
    if (rawText.trim()) {
      try {
        parsed = JSON.parse(rawText);
      } catch (caught) {
        const cause = Errors.toError(caught);
        throw new RuntimeHostError('CONTROL_HTTP_ERROR', `Invalid JSON from Control API ${subpath}: ${cause.message}`, {
          status: resp.status,
          parentError: cause,
        });
      }
    }

    if (!resp.ok) {
      const errMsg = typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String(parsed.error)
        : rawText || `HTTP ${resp.status}`;
      throw new RuntimeHostError('CONTROL_HTTP_ERROR', `Control API ${method} ${subpath} (${resp.status}): ${errMsg}`, {
        status: resp.status,
      });
    }

    return parsed as TResult;
  }
}
