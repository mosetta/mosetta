import { Errors } from '@mosetta/core';
import type { IServerActionError } from './serializers';

/** the contract of an action that answers with a stream of events — shared by both sides, as a ServerActionToken */
export class ServerActionStreamToken<TIn extends {}, TEvent> {
  readonly inputType!: TIn;

  readonly eventType!: TEvent;

  readonly actionName: string;

  /** the server tile implementing it — the calling block's own tile when left out (as ServerActionToken) */
  readonly serverModuleName?: string;

  /** cache tags made stale when a stream ends — it may have changed what queries show, even when cut */
  readonly invalidates?: readonly string[];

  constructor({ actionName, serverModuleName, invalidates }: {
    readonly actionName: string;
    readonly serverModuleName?: string;
    readonly invalidates?: readonly string[];
  }) {
    this.actionName = actionName;
    this.serverModuleName = serverModuleName;
    this.invalidates = invalidates;
  }
}

export const STREAM_CONTENT_TYPE = 'text/event-stream';

/** one event of a stream, as a frame */
export const streamEventFrame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;
/** the frame a stream ends with when the action finished */
export const STREAM_END_FRAME = 'event: end\ndata: {}\n\n';
/** the frame a stream ends with when the action failed along the way */
export const streamErrorFrame = (error: IServerActionError): string => `event: error\ndata: ${JSON.stringify(error)}\n\n`;
/** a frame of nothing, sent while the action is quiet: a connection with no bytes for long is closed on the way */
export const STREAM_BEAT_FRAME = ': beat\n\n';

/** how a stream ended, as its reader saw it: `{}` — the action finished */
export interface IServerActionStreamEnd {
  /** refused before it began, failed along the way, or cut */
  readonly error?: IServerActionError;
  /** the reader stopped it */
  readonly stopped?: boolean;
}

function parseErrorPayload(rawJson: string): IServerActionError {
  const fallback: IServerActionError = { code: 'SERVER_ACTION_FAILED' };
  try {
    const said = JSON.parse(rawJson) as Partial<IServerActionError>;
    if (typeof said.code !== 'string') return fallback;
    const hasStatus = typeof said.status === 'number'
      && Number.isInteger(said.status)
      && said.status >= 400
      && said.status <= 599;
    return {
      code: said.code,
      ...(typeof said.message === 'string' ? { message: said.message } : {}),
      ...(hasStatus ? { status: said.status } : {}),
    };
  } catch {
    // fallback: a broken error frame still reports SERVER_ACTION_FAILED
    return fallback;
  }
}

function parseSseFrame(raw: string): { readonly name: string; readonly data: string[] } {
  let name = 'message';
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') name = value;
    else if (field === 'data') data.push(value);
  }
  return { name, data };
}

/** Reads an SSE stream of server-action events to completion or abort. */
export class ServerActionStreamReader {
  static async read<TEvent>(
    body: ReadableStream<Uint8Array>,
    onEvent: (event: TEvent) => void,
    signal?: AbortSignal,
  ): Promise<IServerActionStreamEnd> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const cancelQuietly = (): void => {
      reader.cancel().catch(() => undefined);
    };
    const stopped = (): IServerActionStreamEnd => {
      cancelQuietly();
      return { stopped: true };
    };
    const handleFrame = (raw: string): IServerActionStreamEnd | null => {
      const { name, data } = parseSseFrame(raw);
      if (name === 'end') return {};
      if (name === 'error') return { error: parseErrorPayload(data.join('\n')) };
      if (!data.length) return null;
      onEvent(JSON.parse(data.join('\n')) as TEvent);
      return null;
    };
    try {
      for (;;) {
        if (signal?.aborted) return stopped();
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (caught) {
          if (signal?.aborted) return stopped();
          return { error: { code: 'SERVER_ACTION_STREAM_CUT', message: Errors.toError(caught).message } };
        }
        if (chunk.done) {
          buffered += decoder.decode();
          const last = buffered.trim() ? handleFrame(buffered.replace(/\r\n?/g, '\n')) : null;
          return last ?? { error: { code: 'SERVER_ACTION_STREAM_CUT', message: 'the stream stopped before its end' } };
        }
        buffered = (buffered + decoder.decode(chunk.value, { stream: true })).replace(/\r\n?/g, '\n');
        let at = buffered.indexOf('\n\n');
        while (at >= 0) {
          const raw = buffered.slice(0, at);
          buffered = buffered.slice(at + 2);
          const end = handleFrame(raw);
          if (end) {
            cancelQuietly();
            return end;
          }
          at = buffered.indexOf('\n\n');
        }
      }
    } catch (caught) {
      cancelQuietly();
      throw caught;
    }
  }
}

/**
 * An action's stream read to its end: every event to `onEvent` as it comes. Never rejects with what
 * the stream said or how it broke — that is the answer; a throw of `onEvent` cancels the stream and
 * is thrown. `signal` — the reader stopping it: `{ stopped: true }`.
 *
 * @deprecated Use ServerActionStreamReader.read(...) instead.
 */
export async function readServerActionStream<TEvent>(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: TEvent) => void,
  signal?: AbortSignal,
): Promise<IServerActionStreamEnd> {
  return ServerActionStreamReader.read(body, onEvent, signal);
}
