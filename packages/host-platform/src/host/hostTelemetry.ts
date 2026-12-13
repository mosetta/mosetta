import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import type { ITelemetrySink } from '@mosetta/telemetry-core';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { TelemetrySchemaCatalog } from '@mosetta/telemetry/schema';
import type { IDescriptorWithTelemetry, IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { TelemetryTokenService } from '@mosetta/telemetry/token';
import { allowedPalettesOf, loadTelemetryDescriptorsFromStore } from '../palettes/storeCatalogReader';
import { HOST_PROJECT } from './hostConfigTypes';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';
import type { ITelemetryManagementStores } from './telemetry/telemetryManagement';

export { handleHostTelemetry } from './hostTelemetryHandler';

export const TELEMETRY_PATH = '/__mosetta__/telemetry';
export const TELEMETRY_BEACON_PATH = '/__mosetta__/t';

export interface ITelemetryEnv {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
  readonly TELEMETRY_BROWSER_INGEST_URL?: string;
}

export interface ITelemetrySchemaOptions {
  readonly providers?: readonly IStoreConnector[];
  readonly disabledDistributions?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly sink?: ITelemetrySink | null;
  readonly canReadCode?: boolean;
  readonly management?: ITelemetryManagementStores | null;
  readonly canManage?: boolean;
}

export interface IHostRequestTraceSession {
  readonly trace: RequestTrace | null;
  readonly factoryTelemetry: IFactoryTelemetry | undefined;
  finish(statusCode: number): void;
}

const sinkCache = new Map<string, HttpTelemetrySink>();
const readerCache = new Map<string, HttpTelemetryReader>();
const catalogCache = new Map<string, { readonly at: number; readonly catalog: IProjectTelemetryCatalog }>();
const syncedSchemaHashes = new Map<string, string>();
const CATALOG_TTL_MS = 30_000;

/** Fast check whether this isolate has already synced a project's telemetry schema to the collector. */
export function hasSyncedProjectSchema(projectId: string): boolean {
  return syncedSchemaHashes.has(projectId);
}

/** Build portable host telemetry bindings from env (returns null when TELEMETRY_INGEST_URL/SECRET are unset). */
export function hostTelemetryOf(env: ITelemetryEnv, options: { readonly flushIntervalMs?: number } = {}): IHostTelemetry | null {
  const ingestUrl = env.TELEMETRY_INGEST_URL?.trim() ?? '';
  const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
  if (!ingestUrl || !secret) return null;
  const cacheKey = `${ingestUrl}|${options.flushIntervalMs ?? 0}`;
  let sink = sinkCache.get(cacheKey);
  if (!sink) {
    sink = new HttpTelemetrySink({ ingestUrl, secret, flushIntervalMs: options.flushIntervalMs ?? 0 });
    sinkCache.set(cacheKey, sink);
  }
  let reader = readerCache.get(ingestUrl);
  if (!reader) {
    reader = new HttpTelemetryReader({ ingestUrl, secret });
    readerCache.set(ingestUrl, reader);
  }
  const browserIngestUrl = env.TELEMETRY_BROWSER_INGEST_URL?.trim() || TELEMETRY_BEACON_PATH;
  return { sink, reader, browserIngestUrl, tokenSecret: secret };
}

function connectorSignature(p: IStoreConnector): string {
  const c = p.connector;
  if (c.transport === 'web') return `${p.source ?? ''}:web:${c.url}`;
  if (c.transport === 's3') return `${p.source ?? ''}:s3:${c.endpoint}:${c.bucket}:${c.prefix ?? ''}`;
  return `${p.source ?? ''}:cap:${c.binding}`;
}

/**
 * Load a project's telemetry event catalog (built-in host events + connected palette schemas
 * lazily loaded from `index.json` -> `<pkg>@<latest>/manifest.json` -> flagged `.json` descriptors).
 */
export async function loadProjectTelemetryCatalog(
  projectId: string,
  options: ITelemetrySchemaOptions = {},
): Promise<IProjectTelemetryCatalog> {
  const providers = (options.providers ?? []).filter((p) => p.store === 'public-code');
  const disabled = new Set(options.disabledDistributions ?? []);
  const cacheKey = `${projectId}|${providers.map(connectorSignature).join(',')}|${[...disabled].sort().join(',')}`;
  const now = Date.now();
  const cached = catalogCache.get(cacheKey);
  if (cached && now - cached.at < CATALOG_TTL_MS) return cached.catalog;

  const descriptors: IDescriptorWithTelemetry[] = [];
  const hosts = tileHostsOf(providers);
  if (hosts.length > 0) {
    const stores = new StoreConnectors(providers, options.fetchImpl);
    const fetched = await Promise.all(hosts.map(async (host) => {
      try {
        const handle = stores.pickIn(host, 'public-code', 'get');
        if (!handle) return [] as IDescriptorWithTelemetry[];
        return await loadTelemetryDescriptorsFromStore(handle, {
          allowedPalettes: allowedPalettesOf(providers, host, 'public-code'),
          disabled,
        });
      } catch {
        // fallback: unreachable palette descriptor is skipped when building the telemetry catalog
        return [] as IDescriptorWithTelemetry[];
      }
    }));

    for (const list of fetched) {
      descriptors.push(...list);
    }
  }

  const catalog = TelemetrySchemaCatalog.build(projectId, descriptors);
  if (catalogCache.size >= 128) {
    const oldest = catalogCache.keys().next().value;
    if (oldest !== undefined) catalogCache.delete(oldest);
  }
  catalogCache.set(cacheKey, { at: now, catalog });
  return catalog;
}

/**
 * Load a project's telemetry catalog and push any declared palette event schemas to the
 * collector (`PUT /v1/schema`) whenever the schema hash changed.
 */
export async function syncProjectTelemetrySchema(
  projectId: string,
  reader: ITelemetryReader | null | undefined,
  options: ITelemetrySchemaOptions = {},
): Promise<IProjectTelemetryCatalog> {
  const catalog = await loadProjectTelemetryCatalog(projectId, options);
  if (reader?.syncSchema && syncedSchemaHashes.get(projectId) !== catalog.schemaHash) {
    const paletteEvents = catalog.groups
      .filter((g) => g.source === 'palette')
      .flatMap((g) => g.events);
    try {
      await reader.syncSchema(projectId, paletteEvents, catalog.schemaHash);
      syncedSchemaHashes.set(projectId, catalog.schemaHash);
    } catch {
      // safe: best-effort sync; schema endpoint and site requests must not fail if collector sync fails
    }
  }
  return catalog;
}

const NOOP_TRACE_SESSION: IHostRequestTraceSession = {
  trace: null,
  factoryTelemetry: undefined,
  finish: () => undefined,
};

/** True for non-editor, non-cabinet user ServerAction routes that should emit project telemetry. */
export function isExternalServerAction(pathname: string): boolean {
  if (!pathname.startsWith('/api/server-action/')) return false;
  return !pathname.startsWith('/api/server-action/@mosetta/editor@')
    && !pathname.startsWith('/api/server-action/@mosetta/editor/')
    && !pathname.startsWith('/api/server-action/@mosetta/cabinet@')
    && !pathname.startsWith('/api/server-action/@mosetta/cabinet/');
}

/** Initialize per-request edge telemetry tracing for public host traffic (no-op when disabled). */
export async function startHostRequestTrace(
  request: Request,
  config: IHostConfig,
  options: { readonly enabled: boolean; readonly isAction?: boolean; readonly waitUntil?: (work: Promise<unknown>) => void },
): Promise<IHostRequestTraceSession> {
  if (!options.enabled) return NOOP_TRACE_SESSION;
  const url = new URL(request.url);
  const projectId = config.projectId ?? HOST_PROJECT;
  const trace = new RequestTrace({
    projectId,
    traceId: request.headers.get(TRACE_ID_HEADER) || undefined,
    host: url.host,
    path: options.isAction ? url.pathname : (url.pathname + url.search),
    stage: options.isAction ? 'action' : 'edge',
  });
  const telemetryHost = config.telemetry;
  if (!telemetryHost) {
    // Correlation-only session: stamps X-Mosetta-Trace-Id and error JSON traceId without requiring a sink.
    return {
      trace,
      factoryTelemetry: { trace, projectId },
      finish: () => undefined,
    };
  }
  const ip = config.clientIp?.(request) ?? '';
  const ua = request.headers.get('user-agent') ?? '';
  if (telemetryHost.tokenSecret) {
    const vh = await TelemetryTokenService.dailyVisitorHash({
      secret: telemetryHost.tokenSecret,
      projectId,
      ip,
      userAgent: ua,
    }).catch(() => '');
    if (vh) trace.enrich({ visitorHash: vh });
  }
  trace.step('request.start', 'edge', { attrs: { method: request.method } });

  const factoryTelemetry: IFactoryTelemetry = {
    trace,
    projectId,
    emitEvents: (events) => {
      if (!events.length) return;
      telemetryHost.sink.emit(events);
      const flushed = telemetryHost.sink.flush?.();
      if (flushed) options.waitUntil?.(flushed.catch(() => undefined));
    },
    ...(!options.isAction && telemetryHost.tokenSecret ? {
      clientConfigFor: async ({ route, pageId }) => {
        const ingestUrl = telemetryHost.browserIngestUrl || TELEMETRY_BEACON_PATH;
        const ingestToken = await TelemetryTokenService.signIngestToken({
          projectId,
          traceId: trace.traceId,
          route,
          pageId,
          visitorHash: trace.currentContext.visitorHash,
          exp: Math.floor(Date.now() / 1000) + 1800,
        }, telemetryHost.tokenSecret!);
        return { ingestUrl, ingestToken, traceId: trace.traceId, projectId, route, pageId };
      },
    } : {}),
  };

  return {
    trace,
    factoryTelemetry,
    finish: (statusCode: number): void => {
      trace.finish(telemetryHost.sink, statusCode);
      const flushed = telemetryHost.sink.flush?.();
      if (flushed) options.waitUntil?.(flushed.catch(() => undefined));
      if (telemetryHost.reader?.syncSchema && !hasSyncedProjectSchema(projectId)) {
        const synced = syncProjectTelemetrySchema(projectId, telemetryHost.reader, {
          providers: config.providers,
          disabledDistributions: config.disabledDistributions,
          fetchImpl: config.siteFetch ?? undefined,
        });
        options.waitUntil?.(synced.catch(() => undefined));
      }
    },
  };
}
