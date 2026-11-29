// Per-request telemetry trace initialization for `serveDev`.
import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { RequestTrace, TRACE_ID_HEADER } from '@mosetta/telemetry';
import { TelemetryIngestController } from '@mosetta/telemetry/ingest';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { TelemetryTokenService } from '@mosetta/telemetry/token';
import { DEV_PROJECT, TELEMETRY_BEACON_PATH } from './devServerTypes';
import type { IDevRuntimeState, IDevTelemetryState } from './devServerTypes';

export interface IRequestTelemetryHandle {
  readonly factoryTelemetry?: IFactoryTelemetry;
  finish(status: number): void;
}

export function telemetryOf(state: IDevRuntimeState): IDevTelemetryState {
  if (!state.telemetry) {
    const secret = 'mosetta-dev-telemetry-local-secret';
    const store = new MemoryTelemetryStore(10_000);
    const ingest = new TelemetryIngestController({
      store,
      secret,
      flushIntervalMs: 0,
      filterBots: false,
      browserRateLimitPerMin: 2000,
    });
    state.telemetry = { store, ingest, secret };
  }
  return state.telemetry;
}

export async function createRequestTelemetry(
  request: Request,
  url: URL,
  options: { readonly state: IDevRuntimeState; readonly reqPath: string },
): Promise<IRequestTelemetryHandle> {
  const isWorkbench = options.reqPath === '/workbench' || options.reqPath.startsWith('/workbench/');
  if (isWorkbench || options.reqPath.startsWith('/__mosetta__')) {
    return { finish: () => undefined };
  }
  const tel = telemetryOf(options.state);
  const trace = new RequestTrace({
    projectId: DEV_PROJECT,
    traceId: request.headers.get(TRACE_ID_HEADER) || undefined,
    host: url.host,
    path: url.pathname + url.search,
    stage: 'edge',
  });
  const vh = await TelemetryTokenService.dailyVisitorHash({
    secret: tel.secret,
    projectId: DEV_PROJECT,
    ip: '127.0.0.1',
    userAgent: request.headers.get('user-agent') ?? '',
  }).catch(() => '');
  if (vh) trace.enrich({ visitorHash: vh });
  trace.step('request.start', 'edge', { attrs: { method: request.method } });
  trace.step('request.passed', 'gate');

  const factoryTelemetry: IFactoryTelemetry = {
    trace,
    clientConfigFor: async ({ route, pageId }) => {
      const ingestToken = await TelemetryTokenService.signIngestToken({
        projectId: DEV_PROJECT,
        traceId: trace.traceId,
        route,
        pageId,
        visitorHash: trace.currentContext.visitorHash,
        exp: Math.floor(Date.now() / 1000) + 1800,
      }, tel.secret);
      return {
        ingestUrl: TELEMETRY_BEACON_PATH,
        ingestToken,
        traceId: trace.traceId,
        projectId: DEV_PROJECT,
        route,
        pageId,
      };
    },
  };
  return {
    factoryTelemetry,
    finish: (status: number): void => {
      trace.finish({ emit: (batch) => void tel.store.writeBatch(batch) }, status);
    },
  };
}
