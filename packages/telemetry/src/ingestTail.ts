import { TelemetryQueryError } from './errors';
import { TelemetryIngestParser } from './ingestValidation';
import { TelemetryQueryEvaluator } from './queryEvaluator';
import { TelemetryQueryParser } from './queryParser';
import { TelemetryTimeRangeParser } from './queryTimeRange';
import type { TFilterNode } from './queryTypes';
import type { TTelemetryListener } from './types';

export interface ITailStreamOptions {
  readonly url: URL;
  readonly signal: AbortSignal;
  readonly subscribe: (projectId: string, listener: TTelemetryListener) => () => void;
}

/** Builds Server-Sent Events (SSE) live tail streams filtered by an optional telemetry query AST. */
export class TelemetryTailStream {
  static createResponse(options: ITailStreamOptions): Response {
    const projectId = options.url.searchParams.get('projectId') ?? '';
    if (!projectId) {
      return TelemetryIngestParser.jsonResponse(400, { error: 'MISSING_PROJECT_ID' });
    }
    const rawQ = options.url.searchParams.get('q') ?? '';
    let filterAst: TFilterNode | null = null;
    if (rawQ.trim()) {
      const parsed = TelemetryQueryParser.parse(TelemetryTimeRangeParser.extractFilterPart(rawQ));
      if (!parsed.ok) {
        return TelemetryIngestParser.errorResponse(new TelemetryQueryError(parsed.error, parsed.offset));
      }
      filterAst = parsed.query.filter;
    }

    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      unsubscribe?.();
      unsubscribe = null;
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(': connected\n\n'));
        unsubscribe = options.subscribe(projectId, (events) => {
          const matched = filterAst
            ? events.filter((ev) => TelemetryQueryEvaluator.evaluateFilter(filterAst, ev))
            : events;
          if (matched.length === 0) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(matched)}\n\n`));
          } catch {
            // safe: stream controller closed by client; unsubscribe and stop heartbeat
            cleanup();
          }
        });
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            // safe: stream controller closed; stop heartbeat
            cleanup();
          }
        }, 15_000);
        const end = (): void => {
          cleanup();
          try {
            controller.close();
          } catch {
            // safe: stream controller already closed
          }
        };
        if (options.signal.aborted) end();
        else options.signal.addEventListener('abort', end, { once: true });
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  }
}
