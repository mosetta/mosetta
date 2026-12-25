import { Errors } from '@mosetta/core';
import { SingleDiToken } from '@mosetta/di';
import { formatTileId } from '@mosetta/runtime/naming';
import { ServerActionInvariantError } from '../errors';
import type { IServerActionClientCache } from './cache';

// ---- canonical naming ----
/** canonical full-id of a SERVER module: <pkg>@<ver>/<tile>/server */
export function fullServerTileId({ namespace, name, version }: {
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
}): string {
  return formatTileId({ pkg: namespace, version: String(version).trim(), tile: name, facet: 'server' });
}

// ---- request / result shapes ----
export interface IServerActionRequest {
  /** canonical full-id of the target server module (direct file addressing) */
  readonly fullId: string;
  readonly actionName: string;
  readonly input: unknown;
  /** where the call comes from — the page and the node (blockOrigin) — absent outside a page */
  readonly origin?: string | null;
}

// The error shape ON THE WIRE — exactly what the isolate glue returns ({ error: { code, ... } });
// transport-level failures are mapped into the same shape by the client executor.
export interface IServerActionError {
  readonly code: string;
  /** The original private callback refusal after an action stream has already begun. */
  readonly status?: number;
  readonly message?: string;
  readonly issues?: unknown[];
  /** End-to-end distributed trace identifier for looking up this error in project telemetry. */
  readonly traceId?: string;
}

export interface IServerActionResult<TOutput = unknown> {
  readonly requestHash: string;
  readonly output?: TOutput;
  readonly error?: IServerActionError;
  /** Client-side cache policy propagated from `@DiServerAction(..., { cache: { client } })`. */
  readonly clientCache?: IServerActionClientCache;
}

export interface IContent<T> {
  readonly contentType: string;
  readonly serializerName: string;
  readonly content: T;
}

// ---- when the action fires ----
export enum EServerActionStart {
  START_FROM_SERVER = 'START_FROM_SERVER',
  START_FROM_CLIENT = 'START_FROM_CLIENT',
  START_MANUAL = 'START_MANUAL',
}

// ---- serializers (Web-API; no node:stream / IncomingMessage) ----
export abstract class ClientSerializer {
  protected constructor(readonly serializerName: string) {}

  abstract serializeIntoRequestBody(objectContent: object): Promise<IContent<BodyInit>>;

  abstract parseFromString(content: IContent<string>): Promise<object>;

  abstract parseFromResponse(response: Response): Promise<object>;
}

export abstract class ServerSerializer {
  protected constructor(readonly serializerName: string) {}

  abstract parse(request: Request): Promise<object>;

  abstract serializeIntoString(body: object): Promise<IContent<string>>;
}

export class JsonClientSerializer extends ClientSerializer {
  constructor() {
    super('json');
  }

  serializeIntoRequestBody(objectContent: object): Promise<IContent<BodyInit>> {
    return Promise.resolve({
      content: JSON.stringify(objectContent),
      contentType: 'application/json',
      serializerName: this.serializerName,
    });
  }

  parseFromString(content: IContent<string>): Promise<object> {
    return Promise.resolve(JSON.parse(content.content) as object);
  }

  async parseFromResponse(response: Response): Promise<object> {
    return (await response.json()) as object;
  }
}

export class JsonServerSerializer extends ServerSerializer {
  constructor() {
    super('json');
  }

  async parse(request: Request): Promise<object> {
    const raw = await request.text();
    if (!raw.trim()) {
      throw new ServerActionInvariantError('INVALID_JSON', 'Request body must be valid JSON', {
        status: 400,
        exposure: 'public',
        publicMessage: 'Request body must be valid JSON',
      });
    }
    try {
      return JSON.parse(raw) as object;
    } catch (caught) {
      throw new ServerActionInvariantError('INVALID_JSON', 'Request body must be valid JSON', {
        status: 400,
        exposure: 'public',
        publicMessage: 'Request body must be valid JSON',
        parentError: Errors.toError(caught),
      });
    }
  }

  serializeIntoString(body: object): Promise<IContent<string>> {
    return Promise.resolve({
      content: JSON.stringify(body),
      contentType: 'application/json',
      serializerName: this.serializerName,
    });
  }
}

// ---- token: the client/server contract carrier ----
export class ServerActionToken<TIn extends {}, TOut> {
  readonly inputType!: TIn;

  readonly outputType!: TOut;

  readonly actionName: string;

  /**
   * Name of the SERVER module implementing this action. Omitted -> the calling component's own name.
   */
  readonly serverModuleName?: string;

  /** cache tags this action's QUERY results are labeled with */
  readonly tags?: readonly string[];

  /** cache tags a successful MUTATION of this action invalidates */
  readonly invalidates?: readonly string[];

  readonly customSerializer?: ClientSerializer;

  /**
   * When `true`, client hooks attach the calling block's `x-mosetta-block-origin` header and scope
   * client query caches per block. Must match `'block.settings'` in `@DiServerAction`'s
   * `capabilities` or `optionalCapabilities` (verified at `mosetta build`).
   */
  readonly blockContext?: boolean;

  constructor({
    actionName,
    serverModuleName,
    tags,
    invalidates,
    customSerializer,
    blockContext,
  }: {
    readonly actionName: string;
    readonly serverModuleName?: string;
    readonly tags?: readonly string[];
    readonly invalidates?: readonly string[];
    readonly customSerializer?: ClientSerializer;
    readonly blockContext?: boolean;
  }) {
    this.actionName = actionName;
    this.serverModuleName = serverModuleName;
    this.tags = tags;
    this.invalidates = invalidates;
    this.customSerializer = customSerializer;
    this.blockContext = blockContext;
  }
}

// ---- client-side transport abstraction + DI tokens ----
export interface IExecuteServerActionOptions {
  readonly request: IServerActionRequest;
  readonly requestHash: string;
  readonly customSerializer?: ClientSerializer;
  /** cancellation (queries only — a sent mutation must land: the server write already happened) */
  readonly signal?: AbortSignal;
}

export abstract class ServerActionExecutor {
  abstract executeServerAction<TOutput>(
    options: IExecuteServerActionOptions,
  ): Promise<IServerActionResult<TOutput>>;
}

export const CLIENT_SERIALIZER_TOKEN = new SingleDiToken<ClientSerializer>('@mosetta/server-action/client-serializer');

export const SERVER_ACTION_EXECUTOR_TOKEN = new SingleDiToken<ServerActionExecutor>('@mosetta/server-action/executor');

// ---- route: /api/server-action/<server-module-full-id>/<actionName> ----
export function serverActionRoute(fullId: string, actionName: string): string {
  return `/${['api', 'server-action', fullId, actionName].join('/')}`;
}
