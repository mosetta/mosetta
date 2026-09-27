import { DiContainer, DiMultiService, MultiDiToken } from '@distrojs/di';
import type { Constructable } from '@distrojs/di';
import { VERDICT_VERSION } from './core/verdictTypes';
import type { TRouterVerdict } from './core/verdictTypes';

// @distrojs/router — how a coder authors a ROUTER MODULE: the
// `modules/router/router.router.ts` facet in the app
// declares ONE bag of DI services (same shape as defineServerActionsModule); strategies are just
// services decorated with @DiRouterStrategy — walked by ascending `orderIndex`, first non-null
// verdict wins. The WHOLE routing aspect (DI container, strategy walk, verdict stamping) lives
// HERE and bundles INTO the coder's monolith: the isolate holds exactly one copy of di
// (decorators and container from the same bundle), and the coder updates the framework lib on
// their own release cycle — the glue is pure transport. A router has NO privileges: it never
// writes to the wire (verdicts only) and never spawns isolates itself.

// re-export the DI essentials a strategy author needs (same convention as @distrojs/server-action)
export { DiInject } from '@distrojs/di';
// verdict types + helper constructors (zod-free — safe inside router monoliths)
export * from './core/verdictTypes';

// The strategies' context is a PROVIDER PROJECTION: an `IProvider` list WITHOUT secrets
// (credentials live only in the runner's registry and never enter isolates). A strategy picks
// the provider it needs by store and operations (`new ProviderManager(context.providers).pick(…)`)
// and NAMES store-qualified refs in verdicts; resolution and private-store credentials belong
// to the RUNNER.
import { parseProviders, providersFromSingleOrigin, publicBaseOf } from '@distrojs/provider';
import type { IProvider } from '@distrojs/provider';

// context handed to every strategy alongside the request (the request arrives BODYLESS —
// a strategy that needs the body must route it to a target isolate via an isolate-verdict)
export interface IRouterRequestContext {
  /** the runner's registry as the router may see it: web entries and read-only capabilities — no keys */
  providers: readonly IProvider[];
  // convenience: the app provider's browser-fetchable public base (its identity)
  providerOrigin: string;
}

// the router isolate's env (non-secret context, stamped by the runner): either an explicit
// provider projection, or a single dev origin the standard list derives from
export interface IRouterIsolateEnv {
  readonly PROVIDER_ORIGIN?: string;
  /** explicit provider projection; the shape is validated (`parseProviders`) — composition data */
  readonly PROVIDERS?: unknown;
}

export interface IRouterStrategy {
  // walk position: smaller runs earlier; framework strategies space their indices (100, 1000, …)
  // so custom ones fit between. Equal indices keep registration order (stable sort).
  readonly orderIndex: number;

  handle(
    request: Request,
    context: IRouterRequestContext,
  ): Promise<TRouterVerdict | null> | TRouterVerdict | null;
}

// how the strategy walk collects all registered strategies out of the request container
export const ROUTER_STRATEGIES_TOKEN = new MultiDiToken<IRouterStrategy>('ROUTER_STRATEGIES_TOKEN');

export function DiRouterStrategy() {
  return DiMultiService(ROUTER_STRATEGIES_TOKEN);
}

export interface IRouterModuleDefinition {
  // strategies AND their dependencies alike — one bag, like a server-action module
  services: Constructable[];
}

// what the monolith exports and the transport glue calls
export interface IRouterModule {
  fetch(request: Request, env?: IRouterIsolateEnv): Promise<Response>;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function defineRouterModule({ services }: IRouterModuleDefinition): IRouterModule {
  return {
    async fetch(request: Request, env?: IRouterIsolateEnv): Promise<Response> {
      try {
        // fresh container per request; a coder wanting different DI lifecycles writes their own
        // IRouterModule — the contract is just fetch()
        const di = new DiContainer();
        di.registerServices(...services);

        // ascending orderIndex; equal indices keep registration order (Array#sort is stable)
        const strategies = di
          .getManyByToken(ROUTER_STRATEGIES_TOKEN)
          .sort((a, b) => a.orderIndex - b.orderIndex);

        // an explicit projection wins; without it — the standard single-origin list (dev/small
        // installs). Malformed explicit-projection entries are dropped silently (composition data)
        // capability entries find their stubs in the same env (the host's grants — no keys here)
        const explicit = parseProviders(env?.PROVIDERS, env as Record<string, unknown> | undefined);
        const providers = explicit.length ? explicit : providersFromSingleOrigin(env?.PROVIDER_ORIGIN ?? '');
        const context: IRouterRequestContext = {
          providers,
          providerOrigin: publicBaseOf(providers),
        };
        for (const strategy of strategies) {
          const verdict = await strategy.handle(request, context);
          if (verdict) {
            return json({ v: VERDICT_VERSION, ...verdict }, 200);
          }
        }

        const { pathname } = new URL(request.url);
        return json(
          { v: VERDICT_VERSION, respond: { status: 404, body: `router: no strategy matched ${pathname}` } },
          200,
        );
      } catch (e) {
        return json(
          { error: { code: 'ROUTER_FAILED', message: String((e as Error)?.message ?? e) } },
          500,
        );
      }
    },
  };
}
