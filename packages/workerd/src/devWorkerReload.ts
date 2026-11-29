import { CORS_HEADERS } from './devWorkerAuth';
import type { IDevEnv } from './devWorkerAuth';
import { diskGet } from './devWorkerStorage';

const RELOAD_POLL_MS = 200;

async function reloadStamp(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'reload');
  if (!res.ok) return '';
  return (await res.text()).trim();
}

/** the status as ONE line: a raw newline would end the SSE frame in the middle of the payload */
async function statusLine(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'dev.json');
  if (!res.ok) return '{"ok":true}';
  try {
    return JSON.stringify(JSON.parse(await res.text()));
  } catch {
    // fallback: transient or invalid dev.json defaults to healthy overlay payload
    return '{"ok":true}';
  }
}

/**
 * SSE reload: the worker holds the connections itself and watches a counter that node bumps ONLY
 * on code edits (content edits are written by the editor — a reload would kill its session).
 * Polls the file, like the lock: no back-channel from node is needed at all.
 *
 * The same stream carries the build STATUS (`event: status`) — the page has this connection open
 * anyway, and the browser has no business polling `status.json` beside it: a poll costs one more
 * socket out of the origin's handful, and the answer arrives a whole second late. The status goes
 * out on connect and then only when it changes.
 */
export function sseReload(env: IDevEnv): Response {
  const encoder = new TextEncoder();
  let stopped = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('retry: 1000\n\n'));
      const pump = async (): Promise<void> => {
        let last = await reloadStamp(env);
        let status = '';
        while (!stopped) {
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
              // safe: client disconnected and closed the SSE stream
              return;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, RELOAD_POLL_MS));
        }
      };
      void pump();
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(stream, {
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}
