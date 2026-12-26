// Transparent remote `IDatabaseRpc` adapter over a site's Capabilities HTTP API (`/__mosetta__/capabilities/database/<palette>/*`).
// Credentials remain strictly in the host CLI process and are never exposed to isolate code.
import { CAPABILITIES_API_PREFIX, isReadOnlySql, isStatementBatchReadOnly } from '@mosetta/host-platform/dev-palettes';
import type { IDatabaseQuery, IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import { DevTwinError } from './twinErrors';
import { capabilitiesHeadersFor } from './twinRemoteContent';
import type { IRemoteAuthConfig } from './twinRemoteContent';

const READ_ONLY_DB_HINT = 'Pass --remote-write for staging or --local-db for ephemeral local SQLite';
const DB_HTTP_TIMEOUT_MS = 15_000;

export interface IRemotePaletteDatabaseOptions {
  readonly palette: string;
  readonly auth: IRemoteAuthConfig;
  readonly fetchImpl: typeof fetch;
  readonly remoteWrite: boolean;
}

function readOnlyBlockedError(operation: string): DevTwinError {
  return new DevTwinError(
    'TWIN_WRITE_BLOCKED',
    `Remote database ${operation} blocked by default read-only safety guard (403 DATABASE_READ_ONLY). ${READ_ONLY_DB_HINT}`,
  );
}

async function postDatabaseRpc<T>(
  options: IRemotePaletteDatabaseOptions,
  operation: 'query' | 'batch' | 'migrate',
  payload: unknown,
): Promise<T> {
  const base = options.auth.siteOrigin.replace(/\/+$/, '');
  const url = `${base}${CAPABILITIES_API_PREFIX}/database/${encodeURIComponent(options.palette)}/${operation}`;
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    accept: 'application/json',
    ...capabilitiesHeadersFor(url, options.auth),
  };
  const response = await options.fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(DB_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    const errBody = await response.json().catch(() => null) as {
      readonly error?: { readonly code?: string; readonly message?: string; readonly hint?: string };
    } | null;
    const code = errBody?.error?.code ?? `HTTP_${response.status}`;
    const detail = errBody?.error?.message ?? `Remote database ${operation} failed with HTTP ${response.status}`;
    const hint = errBody?.error?.hint ? ` ${errBody.error.hint}` : '';
    throw new DevTwinError(
      response.status === 403 ? 'TWIN_WRITE_BLOCKED' : 'TWIN_REMOTE_DB_FAILED',
      `${code}: ${detail}.${hint}`.trim(),
    );
  }
  return (await response.json()) as T;
}

/** Creates an `IDatabaseRpc` backed by `/__mosetta__/capabilities/database/<palette>/*` with local read-only guard by default. */
export function createRemotePaletteDatabase(options: IRemotePaletteDatabaseOptions): IDatabaseRpc {
  return {
    async query(sql: string, params: readonly unknown[]): Promise<IDatabaseQuery> {
      if (!options.remoteWrite && !isReadOnlySql(sql)) {
        throw readOnlyBlockedError('write query');
      }
      return postDatabaseRpc<IDatabaseQuery>(options, 'query', { sql, params });
    },

    async batch(statements: readonly IDatabaseStatement[]): Promise<IDatabaseQuery[]> {
      if (!options.remoteWrite && !isStatementBatchReadOnly(statements)) {
        throw readOnlyBlockedError('write batch');
      }
      const reply = await postDatabaseRpc<{ readonly results?: IDatabaseQuery[] }>(options, 'batch', { statements });
      return reply.results ?? [];
    },

    async migrate(migrations: readonly IMigration[]): Promise<string[]> {
      if (!options.remoteWrite) {
        throw readOnlyBlockedError('migrate');
      }
      const reply = await postDatabaseRpc<{ readonly applied?: string[] }>(options, 'migrate', { migrations });
      return reply.applied ?? [];
    },
  };
}
