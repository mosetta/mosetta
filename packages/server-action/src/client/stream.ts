// A streaming action called from anywhere with a `fetch` — the browser (the React hook is a thin
// shell over this), a server, a script: POST the input to the action's address, read its events as
// they come, answer how the stream ended. Never rejects with what the server said or how the way
// broke: a refusal before the stream, a failure along it, a cut — all are the answer.
import {
  BLOCK_ORIGIN_HEADER,
  readServerActionStream,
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
    // not the actions' JSON: a proxy's page, a crash in plain text — its words are the clue
  }
  return { code: `SERVER_ACTION_HTTP_${response.status}`, message: raw.trim().slice(0, 300) || response.statusText };
}

/** calls a streaming action and reads it to its end */
export async function streamServerAction<TEvent>(options: IStreamServerActionOptions<TEvent>): Promise<IServerActionStreamEnd> {
  const { request, onEvent, signal } = options;
  const route = serverActionRoute(request.fullId, request.actionName);
  const address = options.base ? new URL(route, options.base).toString() : route;
  const fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(address, {
      method: 'POST',
      body: JSON.stringify(request.input ?? {}),
      headers: {
        ...options.headers,
        'content-type': 'application/json',
        accept: STREAM_CONTENT_TYPE,
        ...(request.origin ? { [BLOCK_ORIGIN_HEADER]: request.origin } : {}),
      },
      signal,
    });
  } catch (e) {
    if (signal?.aborted) return { stopped: true };
    return { error: { code: 'SERVER_ACTION_NETWORK', message: String((e as Error)?.message ?? e) } };
  }
  if (!response.ok) {
    if (signal?.aborted) return { stopped: true };
    return { error: await refusalOf(response) };
  }
  if (!response.body || !(response.headers.get('content-type') ?? '').startsWith(STREAM_CONTENT_TYPE)) {
    await response.body?.cancel().catch(() => undefined);
    return { error: { code: 'SERVER_ACTION_NOT_A_STREAM', message: 'the action answered with one result, not a stream' } };
  }
  return readServerActionStream(response.body, onEvent, signal);
}
