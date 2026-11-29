// Server-Sent Events (SSE) live reload & build-status streaming for the local dev server.
import { diskGet } from './devServerStorage';
import { CORS } from './devServerTypes';
import type { IDevEnv } from './devServerTypes';
import { abortableDelay } from './devUtils';
import type { IMemoryBuildStore } from './memoryBuildStore';

const RELOAD_POLL_MS = 200;
const SSE_HEADERS = {
  ...CORS,
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
};

async function reloadStamp(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'reload');
  if (!res.ok) return '';
  return (await res.text()).trim();
}

async function statusLine(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'dev.json');
  if (!res.ok) return '{"ok":true}';
  try {
    return JSON.stringify(JSON.parse(await res.text()));
  } catch {
    // fallback: malformed dev.json reports healthy default status.
    return '{"ok":true}';
  }
}

function sseReloadPush(store: IMemoryBuildStore, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const cleanup = (): void => {
    unsubscribe?.();
    unsubscribe = null;
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string): boolean => {
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          // safe: consumer closed the SSE stream; clean up listener.
          cleanup();
          return false;
        }
      };

      let lastStatus = store.statusJson();
      if (!send(`retry: 1000\n\nevent: status\ndata: ${lastStatus}\n\n`)) return;

      const close = (): void => {
        cleanup();
        try {
          controller.close();
        } catch {
          // safe: stream controller may already be closed or cancelled.
        }
      };

      if (signal?.aborted) {
        close();
        return;
      }

      onAbort = close;
      signal?.addEventListener('abort', onAbort, { once: true });

      unsubscribe = store.subscribe((event) => {
        if (event === 'status') {
          const nextStatus = store.statusJson();
          if (nextStatus !== lastStatus) {
            lastStatus = nextStatus;
            send(`event: status\ndata: ${nextStatus}\n\n`);
          }
        } else if (event === 'reload') {
          send('data: reload\n\n');
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

export function sseReload(env: IDevEnv, signal?: AbortSignal): Response {
  if (env.BUILD_STORE) return sseReloadPush(env.BUILD_STORE, signal);
  const encoder = new TextEncoder();
  const stop = new AbortController();
  const abortStream = (): void => stop.abort();
  signal?.addEventListener('abort', abortStream, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('retry: 1000\n\n'));
      const pump = async (): Promise<void> => {
        try {
          let last = await reloadStamp(env);
          let status = '';
          while (!stop.signal.aborted) {
            const nowStatus = await statusLine(env);
            const now = await reloadStamp(env);
            const frames = (nowStatus === status ? '' : `event: status\ndata: ${nowStatus}\n\n`)
              + (now === last ? '' : 'data: reload\n\n');
            status = nowStatus;
            last = now;
            if (frames) {
              try {
                controller.enqueue(encoder.encode(frames));
              } catch {
                // safe: SSE consumer disconnected.
                return;
              }
            }
            await abortableDelay(RELOAD_POLL_MS, stop.signal);
          }
        } finally {
          signal?.removeEventListener('abort', abortStream);
          try {
            controller.close();
          } catch {
            // safe: stream controller may already be closed or cancelled.
          }
        }
      };
      void pump();
    },
    cancel() {
      stop.abort();
      signal?.removeEventListener('abort', abortStream);
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}
