import { DiService, SingleDiToken } from '@mosetta/di';
import type { TConstructable } from '@mosetta/di';
import { z, ZodType } from 'zod';
import type { IBlock, ICaller, IDescribedPermission, IEndpointCall, ServerActionStreamToken, ServerActionToken, ServerSerializer, TActionCapability, TServerActionCache } from '../core/core';
import { ServerActionInvariantError } from '../errors';
import type { IIsolateContext, IServerActionIsolateEnv } from './tokens';

export interface ICreateSchema {
  builder: typeof z;
}

export interface IServerActionPayload<TIn> {
  input: TIn;
  /** the block the call came from, as the HOST read it from the page, or null */
  block: IBlock | null;
}

/** what an action's `authorize` decides by */
export interface IServerActionAccess<TIn> {
  /** the input, parsed and valid */
  input: TIn;
  /** what the host vouches for about the caller — its own words — or null: nobody is vouched for */
  caller: ICaller | null;
  /** the request the action answers (its body already read into `input`) */
  request: Request;
  /** the block the call came from, as the host read it from the page — or null */
  block: IBlock | null;
}

export abstract class ServerAction<TIn, TOut> {
  abstract authorize(access: IServerActionAccess<TIn>): boolean | Response | Promise<boolean | Response>;

  abstract action({ input }: IServerActionPayload<TIn>): Promise<TOut>;

  abstract createSchema(builder: ICreateSchema): ZodType<TIn>;

  customSerializer(): ServerSerializer | undefined {
    return undefined;
  }
}

/** what a streaming action works with */
export interface IServerStreamPayload<TIn, TEvent> {
  input: TIn;
  /** the block the call came from, as the host read it from the page — or null (as an action's) */
  block: IBlock | null;
  /** aborted when nobody reads any more — the tab closed, the reader stopped it: stop working and spending */
  signal: AbortSignal;
  /** sends an event; once the reader left, it does nothing */
  emit(event: TEvent): void;
}

/** An action that answers with a stream of events (`ServerActionStreamToken`). */
export abstract class ServerStreamAction<TIn, TEvent> {
  abstract authorize(access: IServerActionAccess<TIn>): boolean | Response | Promise<boolean | Response>;

  abstract createSchema(builder: ICreateSchema): ZodType<TIn>;

  abstract stream(payload: IServerStreamPayload<TIn, TEvent>): Promise<void>;
}

// Synthetic per-action DI token (derived from the action name).
export function __createSyntheticServerActionToken<TIn extends {}, TOut>(
  serverActionName: string,
): SingleDiToken<ServerAction<TIn, TOut>> {
  return new SingleDiToken<ServerAction<TIn, TOut>>(`@mosetta/server-action/action/${serverActionName}`);
}

export interface IServerActionAbout {
  readonly description?: string;
  /** Publish this action in the project's MCP catalog using its input schema and host grants. */
  readonly mcp?: { readonly name: string; readonly description: string; readonly readOnly?: boolean };
  readonly tool?: boolean | { readonly name?: string };
  readonly readOnly?: boolean;
  readonly address?: boolean | { readonly route?: string };
  readonly permission?: IDescribedPermission;
  /** required host capabilities; disabling any via host policy refuses the call with 403 before execution */
  readonly capabilities?: readonly TActionCapability[];
  /** optional host capabilities; disabling one via host policy omits that grant so the action can degrade cleanly */
  readonly optionalCapabilities?: readonly TActionCapability[];
  /** data extension point(s) this action provides (namespaced `<namespace>.<point>` string or array) */
  readonly provides?: string | readonly string[];
  /** optional declarative caching policy (`'none'` by default) */
  readonly cache?: TServerActionCache;
  /** when true, execute remotely on the palette's publisher host instead of the local site isolate */
  readonly remote?: boolean;
}

export interface IServerEndpointAbout {
  readonly title?: string;
  readonly description: string;
  readonly route?: string;
  readonly settings?: (builder: typeof z) => ZodType<unknown>;
  readonly permission?: IDescribedPermission;
}

export const ACTION_ABOUT = Symbol.for('mosetta.server-action.about');
export const ENDPOINT_ABOUT = Symbol.for('mosetta.server-endpoint.about');

export interface IMarkedAction {
  [ACTION_ABOUT]?: {
    readonly name: string;
    readonly about: IServerActionAbout | null;
    readonly stream?: boolean;
    readonly tokenBlockContext?: boolean;
  };
}

export interface IMarkedEndpoint {
  [ENDPOINT_ABOUT]?: { readonly name: string; readonly about: IServerEndpointAbout | null };
}

export function DiServerAction<TIn extends {}, TOut>(
  serverActionToken: ServerActionToken<TIn, TOut>,
  about?: IServerActionAbout,
): (target: TConstructable<ServerAction<TIn, TOut>>) => void {
  return function DiServerActionDecorator(target: TConstructable<ServerAction<TIn, TOut>>): void {
    const syntheticToken = __createSyntheticServerActionToken<TIn, TOut>(serverActionToken.actionName);
    DiService(syntheticToken)(target);
    (target as unknown as IMarkedAction)[ACTION_ABOUT] = {
      name: serverActionToken.actionName,
      about: about ?? null,
      tokenBlockContext: Boolean(serverActionToken.blockContext),
    };
  };
}

/** A streaming action of this module, by its token's name. */
export function DiServerStreamAction<TIn extends {}, TEvent>(
  token: ServerActionStreamToken<TIn, TEvent>,
  about?: Pick<IServerActionAbout, 'description' | 'mcp' | 'permission' | 'capabilities' | 'optionalCapabilities' | 'remote'>,
): (target: TConstructable<ServerStreamAction<TIn, TEvent>>) => void {
  return function DiServerStreamActionDecorator(target: TConstructable<ServerStreamAction<TIn, TEvent>>): void {
    DiService(__createSyntheticServerActionToken(token.actionName))(target as unknown as TConstructable<ServerAction<TIn, unknown>>);
    (target as unknown as IMarkedAction)[ACTION_ABOUT] = {
      name: token.actionName,
      about: about
        ? {
          ...(about.mcp !== undefined ? { mcp: about.mcp } : {}),
          ...(about.description !== undefined ? { description: about.description } : {}),
          ...(about.permission ? { permission: about.permission } : {}),
          ...(about.capabilities ? { capabilities: about.capabilities } : {}),
          ...(about.optionalCapabilities ? { optionalCapabilities: about.optionalCapabilities } : {}),
          ...(about.remote !== undefined ? { remote: about.remote } : {}),
        }
        : null,
      stream: true,
      tokenBlockContext: Boolean(token.blockContext),
    };
  };
}

/** what a handler decides by and answers: the request whole, who calls, and which address it came to */
export interface IServerEndpointCall {
  readonly request: Request;
  readonly caller: ICaller | null;
  readonly endpoint: IEndpointCall;
}

/** A handler answering at one of the site's addresses. */
export abstract class ServerEndpoint {
  abstract authorize(call: IServerEndpointCall): boolean | Response | Promise<boolean | Response>;

  abstract handle(call: IServerEndpointCall): Promise<Response>;
}

/** the synthetic DI token a handler is found by */
export function __createSyntheticServerEndpointToken(name: string): SingleDiToken<ServerEndpoint> {
  return new SingleDiToken<ServerEndpoint>(`@mosetta/server-action/endpoint/${name}`);
}

/** a handler of this module, by the name its addresses point at */
export function DiServerEndpoint(
  name: string,
  about?: IServerEndpointAbout,
): (target: TConstructable<ServerEndpoint>) => void {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new ServerActionInvariantError('INVALID_ENDPOINT_NAME', `a handler's name is a word: ${name}`, {
      status: 400,
      exposure: 'internal',
    });
  }
  return function DiServerEndpointDecorator(target: TConstructable<ServerEndpoint>): void {
    DiService(__createSyntheticServerEndpointToken(name))(target);
    (target as unknown as IMarkedEndpoint)[ENDPOINT_ABOUT] = { name, about: about ?? null };
  };
}

export interface IServerSideDefinition {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  services: { new (...args: any[]): unknown }[];
}

export interface IServerSide extends IServerSideDefinition {
  fetch(request: Request, env?: IServerActionIsolateEnv, ctx?: IIsolateContext): Promise<Response>;
}
