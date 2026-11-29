import { Errors } from '@mosetta/core';
import {
  STREAM_BEAT_FRAME,
  STREAM_CONTENT_TYPE,
  STREAM_END_FRAME,
  streamErrorFrame,
  streamEventFrame,
} from '../core/core';
import type { IBlock } from '../core/core';
import { CallerFetchError } from '../core/callerFetch';
import { PersonalMemoryError } from '../core/personalMemory';
import type { ServerStreamAction } from './definitions';
import type { IIsolateContext } from './tokens';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TAnyStreamAction = ServerStreamAction<any, any>;

const STREAM_BEAT_MS = 5_000;

export interface IStreamAnswerOptions {
  readonly action: TAnyStreamAction;
  readonly request: Request;
  readonly input: unknown;
  readonly block: IBlock | null;
  readonly ctx: IIsolateContext | undefined;
}

/** Streams ServerStreamAction events over SSE with periodic heartbeats and clean abort propagation. */
export class ServerActionStreamResponder {
  static respond({ action, request, input, block, ctx }: IStreamAnswerOptions): Response {
    const encoder = new TextEncoder();
    const stop = new AbortController();
    let open = true;
    let beat: ReturnType<typeof setInterval> | null = null;
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const finish = (): void => {
      open = false;
      if (beat !== null) clearInterval(beat);
      beat = null;
    };
    const abortStream = (): void => {
      finish();
      stop.abort();
    };
    const send = (frame: string): void => {
      if (!open) return;
      try {
        channel.enqueue(encoder.encode(frame));
      } catch {
        // fallback: reader closed the stream; abort downstream work cleanly
        abortStream();
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        channel = controller;
      },
      cancel() {
        abortStream();
      },
    });
    request.signal?.addEventListener?.('abort', abortStream);
    beat = setInterval(() => send(STREAM_BEAT_FRAME), STREAM_BEAT_MS);
    const work = ServerActionStreamResponder.runWork({
      action,
      request,
      input,
      block,
      signal: stop.signal,
      abortStream,
      send,
      closeChannel: () => {
        const wasOpen = open;
        finish();
        if (!wasOpen) return;
        try {
          channel.close();
        } catch {
          // safe: the reader cancelled while closing
        }
      },
    });
    ctx?.waitUntil(work);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': `${STREAM_CONTENT_TYPE}; charset=utf-8`,
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      },
    });
  }

  private static async runWork(options: {
    readonly action: TAnyStreamAction;
    readonly request: Request;
    readonly input: unknown;
    readonly block: IBlock | null;
    readonly signal: AbortSignal;
    readonly abortStream: () => void;
    readonly send: (frame: string) => void;
    readonly closeChannel: () => void;
  }): Promise<void> {
    try {
      await options.action.stream({
        input: options.input,
        block: options.block,
        signal: options.signal,
        emit: (event: unknown) => options.send(streamEventFrame(event)),
      });
      options.send(STREAM_END_FRAME);
    } catch (caught) {
      if (caught instanceof PersonalMemoryError || caught instanceof CallerFetchError) {
        const safe = new CallerFetchError(caught.status, caught.code, caught.message.slice(0, 1024));
        options.send(streamErrorFrame({ code: safe.code, status: safe.status, message: safe.message }));
      } else {
        options.send(streamErrorFrame({ code: 'SERVER_ACTION_FAILED', message: Errors.toError(caught).message }));
      }
    } finally {
      options.request.signal?.removeEventListener?.('abort', options.abortStream);
      options.closeChannel();
    }
  }
}
