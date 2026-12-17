// The browser transport: POST to the canonical origin-absolute route. Never rejects —
// every failure (HTTP or network) is folded into IServerActionResult.error so the ServerData model is
// the single error channel. The ONE exception is an abort of options.signal: that re-throws.
import { Errors } from '@mosetta/core';
import { DiInject, DiService } from '@mosetta/di';
import { TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import {
  BLOCK_ORIGIN_HEADER,
  CLIENT_SERIALIZER_TOKEN,
  ClientSerializer,
  IExecuteServerActionOptions,
  IServerActionError,
  IServerActionResult,
  parseClientActionCacheControl,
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
    this.fetchImpl = fetch.bind(globalThis);
  }

  protected route(fullId: string, actionName: string): string {
    return serverActionRoute(fullId, actionName);
  }

  private async readErrorResponse(
    response: Response,
    serializer: ClientSerializer,
    signal?: AbortSignal,
  ): Promise<IServerActionError> {
    let error: IServerActionError | undefined;
    let raw = '';
    try {
      raw = await response.text();
      error = ((await serializer.parseFromString({
        content: raw,
        contentType: response.headers.get('content-type') ?? '',
        serializerName: serializer.serializerName,
      })) as { error?: IServerActionError }).error;
    } catch (caught) {
      if (signal?.aborted) throw caught;
      // fallback: unparseable non-2xx body is surfaced via the raw snippet below
    }
    const headerTraceId = response.headers.get(TRACE_ID_HEADER)?.trim() || undefined;
    const base: IServerActionError = error ?? {
      code: `SERVER_ACTION_HTTP_${response.status}`,
      message: raw.trim().slice(0, 300) || response.statusText,
    };
    const traceId = base.traceId ?? headerTraceId;
    return traceId ? { ...base, traceId } : base;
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
          ...(request.origin ? { [BLOCK_ORIGIN_HEADER]: request.origin } : {}),
          ...(traceId ? { [TRACE_ID_HEADER]: traceId } : {}),
        },
        signal: options.signal,
      });

      if (response.ok) {
        const output = (await serializer.parseFromResponse(response)) as TOutput;
        const clientCache = parseClientActionCacheControl(response.headers.get('cache-control'));
        return clientCache ? { requestHash, output, clientCache } : { requestHash, output };
      }

      return {
        requestHash,
        error: await this.readErrorResponse(response, serializer, options.signal),
      };
    } catch (caught) {
      if (options.signal?.aborted) throw caught;
      return {
        requestHash,
        error: { code: 'SERVER_ACTION_NETWORK', message: Errors.toError(caught).message },
      };
    }
  };
}

export class OriginFetchServerActionExecutor extends FetchServerActionExecutor {
  constructor(serializer: ClientSerializer, private readonly origin: string) {
    super(serializer);
  }

  protected override route(fullId: string, actionName: string): string {
    return new URL(serverActionRoute(fullId, actionName), this.origin).toString();
  }
}
