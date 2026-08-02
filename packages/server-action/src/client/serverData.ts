// ServerData v2: IMMUTABLE state snapshots of a server-action call. Sanitized against
// the legacy model's traps: no subscribers on the snapshot (subscriptions live on the manager/handle
// entry), no single-shot auto-clearing, void output IS a success, and no module-level shared instances.
import { IServerActionError, IServerActionResult } from '../core/core';

// Manual-mode (START_MANUAL) trigger: present on EVERY state of a mutation hook so the editor can
// re-run it from any point (Idle → run, Success/Error → run again). Queries never carry it.
export interface IManualStart<TIn> {
  (input: TIn): void;
}

export abstract class ServerData<TOut, TIn = unknown> {
  /** mutation trigger (manual mode only); undefined on query states */
  readonly start?: IManualStart<TIn>;

  protected constructor(start?: IManualStart<TIn>) {
    this.start = start;
  }

  isIdle(): this is IdleServerData<TOut, TIn> {
    // eslint-disable-next-line no-use-before-define
    return this instanceof IdleServerData;
  }

  isLoading(): this is LoadingServerData<TOut, TIn> {
    // eslint-disable-next-line no-use-before-define
    return this instanceof LoadingServerData;
  }

  isSuccess(): this is SuccessServerData<TOut, TIn> {
    // eslint-disable-next-line no-use-before-define
    return this instanceof SuccessServerData;
  }

  isError(): this is ErrorServerData<TOut, TIn> {
    // eslint-disable-next-line no-use-before-define
    return this instanceof ErrorServerData;
  }
}

export class IdleServerData<TOut, TIn = unknown> extends ServerData<TOut, TIn> {
  constructor(start: IManualStart<TIn>) {
    super(start);
  }
}

export class LoadingServerData<TOut, TIn = unknown> extends ServerData<TOut, TIn> {
  /** the in-flight promise — thrown by the hook when opt-in suspense is on */
  readonly waiter: Promise<void>;

  constructor(waiter: Promise<void>, start?: IManualStart<TIn>) {
    super(start);
    this.waiter = waiter;
  }
}

export class SuccessServerData<TOut, TIn = unknown> extends ServerData<TOut, TIn> {
  readonly serverData: TOut;

  constructor(output: TOut, start?: IManualStart<TIn>) {
    super(start);
    this.serverData = output;
  }
}

export class ErrorServerData<TOut, TIn = unknown> extends ServerData<TOut, TIn> {
  readonly serverError: IServerActionError;

  constructor(error: IServerActionError, start?: IManualStart<TIn>) {
    super(start);
    this.serverError = error;
  }
}

/** result → snapshot; ABSENT error = success even for void/undefined output (legacy trap №3) */
export function serverDataOfResult<TOut, TIn>(
  result: IServerActionResult<TOut>,
  start?: IManualStart<TIn>,
): ServerData<TOut, TIn> {
  if (result.error) return new ErrorServerData<TOut, TIn>(result.error, start);
  return new SuccessServerData<TOut, TIn>(result.output as TOut, start);
}
