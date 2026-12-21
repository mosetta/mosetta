import { VpsConfigError } from './errors';

export const CLUSTER_PATH = '/cluster/events';
export const EVENT_LIMIT = 4096;
export const BATCH_SIZE = 16;
export const SESSION_HEADER = 'x-mosetta-session';
export const NODE_HEADER = 'x-mosetta-node';
export const HEARTBEAT_MS = 5000;

export async function* readChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await reader.cancel();
  }
}

interface IDirectSession {
  readonly controller: AbortController;
  readonly id: string;
  readonly queue: string[];
}

interface IDirectClientOptions {
  readonly nodeId: string;
  readonly authorization: string;
  readonly url: string;
  readonly fetch: typeof fetch;
  readonly onFrame: (frame: string) => void;
  readonly onConnect: () => void;
}

/** One streaming response from the primary and at most one batch in flight to it.
 * A break drops unconfirmed hints. Reconnecting clears caches instead of replaying hits. */
export class DirectClusterClient {
  private readonly endpoint: string;

  private readonly headers: Record<string, string>;

  private controller?: AbortController;

  private session?: IDirectSession;

  private retry?: ReturnType<typeof setTimeout>;

  private delayMs = 250;

  constructor(private readonly options: IDirectClientOptions) {
    const url = URL.parse(options.url);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) {
      throw new VpsConfigError('MOSETTA_CLUSTER_URL must be the private primary HTTP origin');
    }
    this.endpoint = url.origin + CLUSTER_PATH;
    this.headers = { authorization: options.authorization, [NODE_HEADER]: options.nodeId };
  }

  get connected(): boolean {
    return Boolean(this.session && !this.session.controller.signal.aborted);
  }

  start(): void {
    this.controller = new AbortController();
    void this.listen(this.controller);
  }

  close(): void {
    clearTimeout(this.retry);
    this.controller?.abort();
    this.controller = undefined;
    this.session = undefined;
  }

  send(frame: string): boolean {
    const session = this.session;
    if (!session || session.controller.signal.aborted) return false;
    if (session.queue.length >= 256) {
      session.controller.abort();
      return false;
    }
    if (session.queue.push(frame) === 1) queueMicrotask(() => {
      void this.flush(session);
    });
    return true;
  }

  private async flush({ queue, controller, id }: IDirectSession): Promise<void> {
    try {
      while (queue.length && !controller.signal.aborted) {
        const batch = queue.slice(0, BATCH_SIZE);
        const result = await this.options.fetch(this.endpoint, {
          method: 'POST',
          headers: { ...this.headers, [SESSION_HEADER]: id },
          body: batch.join('\n'),
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(HEARTBEAT_MS)]),
        });
        if (result.status !== 204) {
          controller.abort();
          await result.body?.cancel();
          break;
        }
        queue.splice(0, batch.length);
      }
    } catch {
      // fallback: A broken return path also requires a fresh subscription and cache reset.
      controller.abort();
    }
  }

  private async listen(controller: AbortController): Promise<void> {
    const expire = () => controller.abort();
    const watchdog = setTimeout(expire, HEARTBEAT_MS * 3);
    try {
      const result = await this.options.fetch(this.endpoint, {
        headers: this.headers, redirect: 'error', signal: controller.signal,
      });
      const id = result.headers.get(SESSION_HEADER);
      if (result.status !== 200 || !result.body || !id || controller.signal.aborted) {
        await result.body?.cancel();
        return;
      }
      this.options.onConnect();
      this.session = { controller, id, queue: [] };
      this.delayMs = 250;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let partial = '';
      for await (const chunk of readChunks(result.body)) {
        if (controller.signal.aborted) break;
        const frames = (partial + decoder.decode(chunk, { stream: true })).split('\n');
        partial = frames.pop()!;
        if (partial.length > EVENT_LIMIT) break;
        if (frames.length) watchdog.refresh();
        for (const frame of frames) {
          if (frame.length > EVENT_LIMIT) return;
          if (frame) this.options.onFrame(frame);
        }
      }
    } catch {
      // fallback: Disconnects and malformed streams fail back to local rate limiting.
    } finally {
      clearTimeout(watchdog);
      controller.abort();
      this.session = undefined;
      if (this.controller === controller) {
        this.retry = setTimeout(() => this.start(), this.delayMs);
        this.retry.unref();
        this.delayMs = Math.min(5000, this.delayMs * 2);
      }
    }
  }
}
