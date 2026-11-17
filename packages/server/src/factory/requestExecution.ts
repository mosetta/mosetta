import type { IEndpointCall, ICallerFetch } from '@mosetta/server-action/core';
import type { IArtifactRef } from '@mosetta/router/core';
import type { TDatabaseGrant, TRequestStoreGrant, TSecretsGrant } from './shared';

/** Matched by the trusted router, independently of application input or forwarding headers. */
export interface IExecutionTarget {
  readonly moduleId: string;
  readonly source: IArtifactRef;
  readonly endpoint: IEndpointCall | null;
}

/** Private invocation ports. No entry is written into a cached Worker Loader configuration. */
export interface IRequestExecution {
  readonly request: Request;
  readonly store?: TRequestStoreGrant;
  readonly secrets?: TSecretsGrant | null;
  readonly database?: TDatabaseGrant | null;
  readonly callerOutbound?: ICallerFetch | null;
}

/** Resolves protected action context after routing; public page rendering never invokes it. */
export type TRequestExecution = (request: Request, target: IExecutionTarget) => Promise<IRequestExecution | Response>;
