import type { IEndpointCall, ICallerFetch, IServerActionCacheConfig, TActionCapability } from '@mosetta/server-action/core';
import type { IArtifactRef } from '@mosetta/router/core';
import type { TDatabaseGrant, TRequestStoreGrant, TSecretsGrant } from './shared';

/** Matched by the trusted router, independently of application input or forwarding headers. */
export interface IExecutionTarget {
  readonly moduleId: string;
  readonly source: IArtifactRef;
  /** Actual resolver location, never forwarding metadata or application input. */
  readonly sourceUrl?: string | null;
  readonly endpoint: IEndpointCall | null;
  /** Target action name parsed from the routed `/api/server-action/...` path (null for endpoint handlers). */
  readonly actionName?: string | null;
  /** Required capabilities declared on `@DiServerAction` in the cached catalog (`undefined` for legacy manifests / handlers). */
  readonly capabilities?: readonly TActionCapability[];
  /** Optional capabilities declared on `@DiServerAction` in the cached catalog. */
  readonly optionalCapabilities?: readonly TActionCapability[];
  /** Declarative cache policy declared on `@DiServerAction` in the cached catalog. */
  readonly cache?: IServerActionCacheConfig;
  /** When true, action executes remotely on the palette's publisher host instead of the local site isolate. */
  readonly remote?: boolean;
}

/** Private invocation ports. No entry is written into a cached Worker Loader configuration. */
export interface IRequestExecution {
  readonly request: Request;
  readonly store?: TRequestStoreGrant;
  readonly secrets?: TSecretsGrant | null;
  readonly database?: TDatabaseGrant | null;
  readonly callerOutbound?: ICallerFetch | null;
  readonly personal?: ICallerFetch | null;
  readonly platform?: ICallerFetch | null;
  readonly code?: ICallerFetch | null;
  /** When true, clears any resolved calling-block context before invoking the isolate (e.g., optional `'block.settings'` denied by policy). */
  readonly stripBlock?: boolean;
}

/** Resolves protected action context after routing; public page rendering never invokes it. */
export type TRequestExecution = (request: Request, target: IExecutionTarget) => Promise<IRequestExecution | Response>;
