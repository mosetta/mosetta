// A streaming action called from anywhere with a `fetch` — POST the input to the action's address,
// read its events as they come, answer how the stream ended. Never rejects on server/network failure.
import { Errors } from '@mosetta/core';
import {
  BLOCK_ORIGIN_HEADER,
  ServerActionStreamReader,
  serverActionRoute,
  STREAM_CONTENT_TYPE,
} from '../core/core';
import type { IServerActionError, IServerActionRequest, IServerActionStreamEnd } from '../core/core';

export interface IStreamServerActionOptions<TEvent> {
  /** the module, the action, the input and where on the page the call comes from */
  readonly request: IServerActionRequest;
  /** every event, as it comes */
  readonly onEvent: (event: TEvent) => void;
  /** stopping it: the server's action is told to stop too (`{ stopped: true }`) */
  readonly signal?: AbortSignal;
  /** the site's origin, for a caller with no page to resolve the address against (a server) */
  readonly base?: string;
  readonly fetchImpl?: typeof fetch;
  /** headers of the caller's own — an `authorization` a server calls with */
  readonly headers?: Readonly<Record<string, string>>;
}

/** a refusal's answer read as the actions' wire error, else a code with a snippet of what came */
async function refusalOf(response: Response): Promise<IServerActionError> {
  const raw = await response.text().catch(() => '');
  try {
    const said = (JSON.parse(raw) as { error?: IServerActionError }).error;
    if (said && typeof said.code === 'string') return said;
  } catch {
    // fallback: non-JSON refusal body is surfaced via status code and raw snippet
  }
  return { code: `SERVER_ACTION_HTTP_${response.status}`, message: raw.trim().slice(0, 300) || response.statusText };
}

function buildStreamHeaders<TEvent>(options: IStreamServerActionOptions<TEvent>): Record<string, string> {
  return {
    ...options.headers,
    'content-type': 'application/json',
    accept: STREAM_CONTENT_TYPE,
    ...(options.request.origin ? { [BLOCK_ORIGIN_HEADER]: options.request.origin } : {}),
  };
}

/** Calls a streaming action over HTTP and reads its SSE events to completion. */
export class ServerActionStreamClient {
  static async stream<TEvent>(options: IStreamServerActionOptions<TEvent>): Promise<IServerActionStreamEnd> {
    const { request, onEvent, signal } = options;
    const route = serverActionRoute(request.fullId, request.actionName);
    const address = options.base ? new URL(route, options.base).toString() : route;
    const fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    let response: Response;
    try {
      response = await fetchImpl(address, {
        method: 'POST',
        body: JSON.stringify(request.input ?? {}),
        headers: buildStreamHeaders(options),
        signal,
      });
    } catch (caught) {
      if (signal?.aborted) return { stopped: true };
      return { error: { code: 'SERVER_ACTION_NETWORK', message: Errors.toError(caught).message } };
    }
    if (!response.ok) {
      return signal?.aborted ? { stopped: true } : { error: await refusalOf(response) };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.body || !contentType.startsWith(STREAM_CONTENT_TYPE)) {
      await response.body?.cancel().catch(() => undefined);
      return { error: { code: 'SERVER_ACTION_NOT_A_STREAM', message: 'the action answered with one result, not a stream' } };
    }
    return ServerActionStreamReader.read(response.body, onEvent, signal);
  }
}

/**
 * Calls a streaming action and reads it to its end.
 *
 * @deprecated Use ServerActionStreamClient.stream(...) instead.
 */
export async function streamServerAction<TEvent>(
  options: IStreamServerActionOptions<TEvent>,
): Promise<IServerActionStreamEnd> {
  return ServerActionStreamClient.stream(options);
}
