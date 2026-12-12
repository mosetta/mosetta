import { TelemetryQueryEngine } from '@mosetta/telemetry/query';
import type { ITelemetryMqlBatchItem, ITelemetryMqlBatchResult } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { boundedBody } from './hostHeaders';
import { symbolicateEventsOnRead } from './hostSymbolication';
import type { ITelemetrySchemaOptions } from './hostTelemetry';

const QUERY_BODY_MAX = 96 * 1024;
const NO_STORE = { 'cache-control': 'no-store' };

export async function runHostTelemetryQueries(options: {
  readonly projectId: string;
  readonly reader: ITelemetryReader;
  readonly queries: readonly ITelemetryMqlBatchItem[];
  readonly schemaOptions?: ITelemetrySchemaOptions;
}): Promise<ITelemetryMqlBatchResult> {
  const { projectId, reader, queries, schemaOptions } = options;
  const result = await TelemetryQueryEngine.runBatch(reader, { projectId, queries });
  if (!schemaOptions) return result;

  const events = result.results.flatMap((item) => 'dataset' in item && item.dataset.kind === 'events' ? item.dataset.rows : []);
  if (!events.length) return result;
  const resolved = await symbolicateEventsOnRead({
    events,
    projectId,
    providers: schemaOptions.providers,
    fetchImpl: schemaOptions.fetchImpl,
    canReadCode: Boolean(schemaOptions.canReadCode),
    reader,
  });
  let start = 0;
  return {
    results: result.results.map((item) => {
      if (!('dataset' in item) || item.dataset.kind !== 'events') return item;
      const end = start + item.dataset.rows.length;
      const rows = resolved.slice(start, end);
      start = end;
      return { ...item, dataset: { ...item.dataset, rows } };
    }),
  };
}

export async function handleTelemetryQueryPost(request: Request, context: {
  readonly projectId: string;
  readonly reader: ITelemetryReader;
  readonly schemaOptions: ITelemetrySchemaOptions;
}): Promise<Response> {
  const body = await boundedBody(request, QUERY_BODY_MAX);
  if (!body) {
    return Response.json({ error: { code: 'QUERY_TOO_LARGE', message: 'Telemetry query payload exceeds 96 KiB' } }, {
      status: 413, headers: NO_STORE,
    });
  }
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // safe: invalid JSON cannot reach the query reader
    return Response.json({ error: { code: 'INVALID_JSON' } }, { status: 400, headers: NO_STORE });
  }

  const { queries, single } = TelemetryQueryEngine.parseBatch(input);
  const result = await runHostTelemetryQueries({ ...context, queries });
  if (!single) return Response.json(result, { headers: NO_STORE });
  const [item] = result.results;
  if ('dataset' in item) return Response.json(item.dataset, { headers: NO_STORE });
  const { error } = item;
  const status = error.code === 'INVALID_QUERY' ? 400 : error.code === 'QUERY_LIMIT_EXCEEDED' ? 422 : 502;
  return Response.json({ error }, { status, headers: NO_STORE });
}
