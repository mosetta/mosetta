import { channel } from 'node:diagnostics_channel';
import { VpsStorageError } from './errors';
import { queueFailure } from './vpsQueueFailure';

const profile = channel('mosetta.vps.session');
const SESSION_LIMIT = 8;
export const READ_LIMIT = 4;
const READ_BACKLOG = 64;
const READ_WAIT_MS = 2_000;
const TRANSACTION_BACKLOG = 128;

interface IWaiter {
  readonly name?: string;
  readonly enter: () => void;
}

/** The native server has eight slots across all namespaces. A read leases one for
 * a single guard phase. Writers and scripts serialize per namespace so competing
 * BEGIN IMMEDIATE calls cannot starve the committing writer of libuv threads. */
export class VpsSqlSessions {
  private readonly writers = new Set<string>();

  private readers = 0;

  // Keep idle primary connections in the low slots. A writer can still
  // reclaim any idle slot, and every handoff uses the same admission queue.
  private readonly active = new Set<number>();

  private readonly waiting: IWaiter[] = [];

  get readCapacityReached(): boolean {
    return !this.available();
  }

  private available(name?: string): boolean {
    if (this.writers.size + this.readers >= SESSION_LIMIT) return false;
    return name === undefined ? this.readers < READ_LIMIT : !this.writers.has(name);
  }

  private reserve(name?: string): void {
    if (name === undefined) this.readers++;
    else this.writers.add(name);
  }

  private release(name?: string): void {
    if (name === undefined) this.readers--;
    else this.writers.delete(name);
    // Give the released slot to the oldest eligible waiter before yielding.
    const index = this.waiting.findIndex(next => this.available(next.name));
    if (index < 0) return;
    const [next] = this.waiting.splice(index, 1);
    this.reserve(next.name);
    next.enter();
  }

  private waitFailure(signal?: AbortSignal): VpsStorageError {
    if (!signal?.aborted) queueFailure('readerExpired');
    return new VpsStorageError('Registry session wait ended');
  }

  private enqueue(name?: string, signal?: AbortSignal): Promise<void> {
    const read = name === undefined;
    const queued = this.waiting.filter(one => (one.name === undefined) === read).length;
    if (queued >= (read ? READ_BACKLOG : TRANSACTION_BACKLOG)) {
      queueFailure(read ? 'readerFull' : 'writerFull');
      throw new VpsStorageError('SQL session queue full');
    }
    if (!read) return new Promise<void>(enter => this.waiting.push({ name, enter }));
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter: IWaiter = { enter: resolve };
    const cancel = () => {
      const index = this.waiting.indexOf(waiter);
      if (index < 0) return;
      this.waiting.splice(index, 1);
      reject(this.waitFailure(signal));
    };
    const timer = setTimeout(cancel, READ_WAIT_MS);
    signal?.addEventListener('abort', cancel, { once: true });
    this.waiting.push(waiter);
    return promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    });
  }

  async run<T>(name: string | undefined, work: (slot: number) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new VpsStorageError('Registry session cancelled');
    const entered = profile.hasSubscribers ? performance.now() : undefined;
    if (this.available(name)) this.reserve(name);
    else {
      const start = performance.now();
      await this.enqueue(name, signal);
      // A handoff can win the race against an abort or a delayed timer.
      if (signal?.aborted || (name === undefined && performance.now() - start >= READ_WAIT_MS)) {
        this.release(name);
        throw this.waitFailure(signal);
      }
    }
    let slot = name === undefined ? 0 : SESSION_LIMIT - 1;
    while (this.active.has(slot)) slot += name === undefined ? 1 : -1;
    this.active.add(slot);
    try {
      if (entered !== undefined) profile.publish({ kind: name === undefined ? 'reader' : 'writer', ms: performance.now() - entered });
      return await work(slot);
    } finally {
      this.active.delete(slot);
      this.release(name);
    }
  }
}
