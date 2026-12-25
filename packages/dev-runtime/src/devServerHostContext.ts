// Host context and loopback-aware outbound loader helpers for `createDevRuntimeCore`.
import type { IHostContext } from '@mosetta/server/storeCapability';
import { createStoreCapability } from '@mosetta/server/storeGrant';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IWorkerCode, IWorkerLoader } from '@mosetta/server/types';
import {
  devContentCallbackRequest,
  devContentFailure,
  verifyDevContentPrincipal,
} from './devContent';
import type { IDevContentCallbackProps } from './devContent';
import { createDevSecretsFactory } from './devSecrets';
import { serveDev } from './devServer';
import type { IDevEnv, IDevRuntimeFetchers, IDevRuntimeState } from './devServerTypes';
import { createDevStoreReadFactory } from './devStoreReads';
import { IntersectionLimitError } from './errors';
import type { IIntersectionLimits } from './errors';
import { isBlockedInternalUrl } from './limits';
import type { IDatabaseGrantProps } from '@mosetta/server/database';
import { DEV_PROJECT } from './devServerTypes';
import { NodeProjectDatabase } from './nodeSqlStorage';

export interface ILocalOutboundOptions {
  readonly localOrigins: ReadonlySet<string>;
  readonly publicFetch?: (request: Request) => Promise<Response>;
  readonly resolvedLimits: IIntersectionLimits;
  readonly getState: () => IDevRuntimeState | null;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
}

export function wrapLoaderWithLocalOutbound(
  loader: IWorkerLoader,
  options: ILocalOutboundOptions,
): IWorkerLoader {
  const allowedOriginsSet = new Set<string>(options.resolvedLimits.allowedFetchOrigins);
  const realFetch = fetch.bind(globalThis);

  const makeLocalOutbound = (isolateName: string) => ({
    async fetch(req: Request): Promise<Response> {
      let reqOrigin: string | null = null;
      try {
        reqOrigin = new URL(req.url).origin;
      } catch {
        // safe: malformed URL will be rejected by SSRF guard or fetch.
        reqOrigin = null;
      }
      if (reqOrigin && options.localOrigins.has(reqOrigin)) {
        return options.getState()!.localFetch(req);
      }
      if (options.resolvedLimits.enforceSsrf && isBlockedInternalUrl(req.url, allowedOriginsSet)) {
        const err = new IntersectionLimitError(
          'BLOCKED_INTERNAL_FETCH',
          `Blocked internal network fetch (SSRF guard, CF ∩ VPS intersection): ${req.url}`,
          { url: req.url },
        );
        options.onLimitViolation?.(err, isolateName);
        throw err;
      }
      if (!options.publicFetch) return realFetch(req);
      if (reqOrigin && allowedOriginsSet.has(reqOrigin)) return realFetch(req, { redirect: 'manual' });
      return options.publicFetch(req);
    },
  });

  const attach = (code: IWorkerCode, isolateName: string): IWorkerCode => (
    code.globalOutbound === undefined ? { ...code, globalOutbound: makeLocalOutbound(isolateName) } : code
  );

  return {
    get(name, factory) {
      return loader.get(name, async () => attach(await factory(), name));
    },
    ...(loader.load ? { load: (code: IWorkerCode) => loader.load!(attach(code, 'once')) } : {}),
  };
}

export interface IDevHostContextDeps {
  readonly db: NodeProjectDatabase;
  readonly databaseDir: string;
  readonly secrets: IDevRuntimeFetchers['secrets'];
  readonly shutdownSignal: AbortSignal;
}

// Only the trusted execution adapter chooses the database. Keep palette files separate from
// both the site's application database and the managed content and consent registry.
function databaseFactory(deps: IDevHostContextDeps) {
  const databases = new Map<string, NodeProjectDatabase>();
  deps.shutdownSignal.addEventListener('abort', () => {
    for (const database of databases.values()) database.close();
    databases.clear();
  }, { once: true });
  return ({ props }: { props: IDatabaseGrantProps }) => {
    if (deps.shutdownSignal.aborted) return null;
    if (props.project === DEV_PROJECT) return deps.db;
    if (!/^palette-[0-9a-f]{40}$/.test(props.project)) return null;
    let database = databases.get(props.project);
    if (!database) {
      database = new NodeProjectDatabase(deps.databaseDir, { fileName: `${props.project}.sqlite` });
      databases.set(props.project, database);
    }
    return database;
  };
}

export function buildDevHostContext(
  env: IDevEnv,
  state: IDevRuntimeState,
  deps: IDevHostContextDeps,
): IHostContext {
  const ctx: IHostContext = {
    exports: {
      StoreCapability: ({ props }: { readonly props: IHostStoreGrant }) => createStoreCapability(props, state.localFetch),
      DevSecrets: createDevSecretsFactory(deps.secrets, env.DEV_APP_ROOT),
      DevStoreRead: createDevStoreReadFactory(env),
      DatabaseCapability: databaseFactory(deps),
      DevCallerOutbound: ({ props }: { readonly props: IDevContentCallbackProps }) => ({
        fetch: async (callbackRequest: Request): Promise<Response> => {
          try {
            const forwarded = devContentCallbackRequest(callbackRequest, props);
            if (!(await verifyDevContentPrincipal(env, props.principal))) {
              return new Response('Local principal expired', { status: 403 });
            }
            return await serveDev(forwarded, env, ctx, props.principal, deps.shutdownSignal);
          } catch (error) {
            // fallback: map typed/limit errors to HTTP responses.
            return devContentFailure(error);
          }
        },
      }),
    },
  };
  return ctx;
}
