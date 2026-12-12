import { TelemetryQueryError } from './errors';
import { TelemetryIngestParser } from './ingestValidation';
import { TelemetryQueryEngine } from './queryEngine';
import type { ITelemetryMqlBatchResult } from './queryMqlTypes';
import type { ITelemetryStore } from './types';

const MAX_MQL_BODY_BYTES = 64 * 1024;

/** Bridges the authenticated host request to the same MQL engine used by the local store. */
export class TelemetryIngestMqlQuery {
  static async execute(request: Request, store: ITelemetryStore): Promise<ITelemetryMqlBatchResult> {
    const body = await TelemetryIngestParser.readJsonBody<Record<string, unknown> | null>(request, MAX_MQL_BODY_BYTES);
    const projectId = body?.projectId;
    if (typeof projectId !== 'string' || !projectId.trim()) throw new TelemetryQueryError('A project is required to query telemetry');
    const { queries } = TelemetryQueryEngine.parseBatch(body);
    const now = body?.nowMs;
    const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : undefined;
    return TelemetryQueryEngine.runBatch(store, { projectId, queries, nowMs, signal: request.signal });
  }
}
