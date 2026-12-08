import { Errors } from '@mosetta/core';
import { ServerActionExecutor } from '@mosetta/server-action/core';
import type {
  IExecuteServerActionOptions,
  IServerActionError,
  IServerActionResult,
} from '@mosetta/server-action/core';
import type { IServerSide } from '@mosetta/server-action/server';
import { ActionTestEnv } from './actionEnv';

export interface IRecordedActionCall {
  readonly fullId: string;
  readonly actionName: string;
  readonly input: unknown;
  readonly origin: string | null;
}

export interface IMockActionErrorResult {
  readonly error: IServerActionError;
}

export type TMockActionHandler
  = | ((input: unknown, call: IRecordedActionCall) => unknown)
    | IMockActionErrorResult
    | Readonly<Record<string, unknown>>
    | readonly unknown[]
    | string
    | number
    | boolean
    | null;

function isMockErrorResult(value: unknown): value is IMockActionErrorResult {
  if (!value || typeof value !== 'object' || !('error' in value)) return false;
  const err = (value as { error?: unknown }).error;
  return Boolean(err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string');
}

/** Controlled `ServerActionExecutor` capturing calls and dispatching to mock handlers or a live `ActionTestEnv`. */
export class MockServerActionExecutor extends ServerActionExecutor {
  readonly calls: IRecordedActionCall[] = [];

  private readonly ownActionEnv: ActionTestEnv | null;

  private readonly fallbackEnv: ActionTestEnv | null;

  constructor(
    private readonly handlers: Readonly<Record<string, TMockActionHandler>> = {},
    serverSide?: IServerSide | ActionTestEnv,
  ) {
    super();
    if (serverSide instanceof ActionTestEnv) {
      this.ownActionEnv = null;
      this.fallbackEnv = serverSide;
    } else if (serverSide) {
      this.ownActionEnv = new ActionTestEnv(serverSide);
      this.fallbackEnv = this.ownActionEnv;
    } else {
      this.ownActionEnv = null;
      this.fallbackEnv = null;
    }
  }

  dispose(): void {
    this.ownActionEnv?.dispose();
  }

  executeServerAction = async <TOutput>(
    options: IExecuteServerActionOptions,
  ): Promise<IServerActionResult<TOutput>> => {
    const { request, requestHash } = options;
    const call: IRecordedActionCall = {
      fullId: request.fullId,
      actionName: request.actionName,
      input: request.input,
      origin: request.origin ?? null,
    };
    this.calls.push(call);

    const exactKey = `${request.fullId}/${request.actionName}`;
    const hasExact = Object.prototype.hasOwnProperty.call(this.handlers, exactKey);
    const hasByName = Object.prototype.hasOwnProperty.call(this.handlers, request.actionName);

    if (hasExact || hasByName) {
      const handler = hasExact ? this.handlers[exactKey] : this.handlers[request.actionName];
      return this.runHandler<TOutput>(handler, call, requestHash);
    }

    if (this.fallbackEnv) {
      const inputObj = (request.input && typeof request.input === 'object')
        ? (request.input as Record<string, unknown>)
        : {};
      const result = await this.fallbackEnv.invoke<Record<string, unknown>, TOutput>(request.actionName, inputObj);
      return result.ok
        ? { requestHash, output: result.data as TOutput }
        : { requestHash, error: result.error };
    }

    return {
      requestHash,
      error: {
        code: 'TESTING_ACTION_NOT_MOCKED',
        message: `No mock handler registered for server action "${request.actionName}".`,
      },
    };
  };

  private async runHandler<TOutput>(
    handler: TMockActionHandler,
    call: IRecordedActionCall,
    requestHash: string,
  ): Promise<IServerActionResult<TOutput>> {
    try {
      const resolved = typeof handler === 'function'
        ? await handler(call.input, call)
        : handler;
      if (isMockErrorResult(resolved)) {
        return { requestHash, error: resolved.error };
      }
      return { requestHash, output: resolved as TOutput };
    } catch (caught) {
      const err = Errors.toError(caught);
      return {
        requestHash,
        error: { code: 'SERVER_ACTION_FAILED', message: err.message },
      };
    }
  }
}
