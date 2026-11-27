// The browser transport: POST to the canonical origin-absolute route. Never rejects —
// every failure (HTTP or network) is folded into IServerActionResult.error so the ServerData model is
// the single error channel. The ONE exception is an abort of options.signal: that re-throws, because
// it is not a server outcome — the manager initiated it and discards the whole try.
import { DiInject, DiService } from '@mosetta/di';
import { TRACE_ID_HEADER } from '@mosetta/telemetry';
import {
  BLOCK_ORIGIN_HEADER,
  CLIENT_SERIALIZER_TOKEN,
  ClientSerializer,
  IExecuteServerActionOptions,
  IServerActionError,
  IServerActionResult,
  SERVER_ACTION_EXECUTOR_TOKEN,
  serverActionRoute,
  ServerActionExecutor,
} from '../core/core';

@DiService(SERVER_ACTION_EXECUTOR_TOKEN)
export class FetchServerActionExecutor extends ServerActionExecutor {
  private readonly fetchImpl: typeof fetch;

  constructor(
    @DiInject(CLIENT_SERIALIZER_TOKEN)
    private readonly defaultSerializer: ClientSerializer,
  ) {
    super();
    // bind to globalThis — the global fetch must not be called as a method of `this`
    this.fetchImpl = fetch.bind(globalThis);
  }

  // origin-relative in the browser (the page origin IS the runner); the ssr isolate overrides
  protected route(fullId: string, actionName: string): string {
    return serverActionRoute(fullId, actionName);
  }

  executeServerAction = async <TOutput>(
    options: IExecuteServerActionOptions,
  ): Promise<IServerActionResult<TOutput>> => {
    const { request, requestHash } = options;
    const serializer = options.customSerializer ?? this.defaultSerializer;

    try {
      const body = await serializer.serializeIntoRequestBody(request.input as object);
      const traceId = (globalThis as { __mosettaTraceId__?: string }).__mosettaTraceId__;
      const response = await this.fetchImpl(this.route(request.fullId, request.actionName), {
        method: 'POST',
        body: body.content,
        headers: {
          ...(body.contentType ? { 'content-type': body.contentType } : {}),
          // where the call comes from: the host reads the block's settings there itself
          ...(request.origin ? { [BLOCK_ORIGIN_HEADER]: request.origin } : {}),
          ...(traceId ? { [TRACE_ID_HEADER]: traceId } : {}),
        },
        signal: options.signal,
      });

      if (response.ok) {
        const output = (await serializer.parseFromResponse(response)) as TOutput;
        return { requestHash, output };
      }

      // non-2xx: the glue's wire format is { error: { code, ... } }; anything else → a synthetic code
      // carrying a snippet of the RAW body — a proxy's HTML page or a plain-text crash is the actual
      // clue, and statusText alone is useless (HTTP/2 dropped reason phrases entirely)
      let error: IServerActionError | undefined;
      let raw = '';
      try {
        raw = await response.text();
        error = ((await serializer.parseFromString({
          content: raw,
          contentType: response.headers.get('content-type') ?? '',
          serializerName: serializer.serializerName,
        })) as { error?: IServerActionError }).error;
      } catch (e) {
        // aborted mid-body-read is not an outcome either — let the outer catch rethrow it;
        // an unparseable body IS surfaced: via the raw snippet below
        if (options.signal?.aborted) throw e;
      }
      return {
        requestHash,
        error: error ?? {
          code: `SERVER_ACTION_HTTP_${response.status}`,
          message: raw.trim().slice(0, 300) || response.statusText,
        },
      };
    } catch (e) {
      // aborted mid-fetch OR mid-body-read: not a network outcome — propagate to the initiator
      if (options.signal?.aborted) throw e;
      return {
        requestHash,
        error: { code: 'SERVER_ACTION_NETWORK', message: String((e as Error)?.message ?? e) },
      };
    }
  };
}

// The ssr-isolate twin: SAME endpoint, but absolute — a worker has no page origin
// to resolve a relative route against. `origin` is the runner origin of the original request
// (rides the render channel). Constructed manually (not DI-scanned) by registerServerActionClient.
export class OriginFetchServerActionExecutor extends FetchServerActionExecutor {
  constructor(serializer: ClientSerializer, private readonly origin: string) {
    super(serializer);
  }

  protected override route(fullId: string, actionName: string): string {
    return new URL(serverActionRoute(fullId, actionName), this.origin).toString();
  }
}
