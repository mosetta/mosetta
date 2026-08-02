import { DiRouterStrategy, ISOLATE_ENTRY_MODULE, isolateVerdict, respondVerdict } from '@distrojs/router';
import type { IRouterRequestContext, IRouterStrategy, TRouterVerdict } from '@distrojs/router';

// ServerActionStrategy: the routing half of server actions — maps the RPC route to
// an isolate-verdict naming the coder monolith. What used to be the runner's hardcoded branch
// (ServerActionRunner route parsing + glue knowledge) is now distribution code living with its
// domain; the monolith carries the execution aspect itself and the runner composes it with the
// UNIVERSAL glue — verdicts never name glue.

// must mirror serverActionRoute() from ../core: /api/server-action/<full-id>/<actionName>
const ROUTE_PREFIX = '/api/server-action/';

@DiRouterStrategy()
export class ServerActionStrategy implements IRouterStrategy {
  // framework strategies space their indices (100, 1000, …) so custom ones fit between
  readonly orderIndex = 100;

  handle(request: Request, context: IRouterRequestContext): TRouterVerdict | null {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(ROUTE_PREFIX)) return null;

    const [fullId, actionName] = pathname.slice(ROUTE_PREFIX.length).split('/').filter(Boolean);
    if (!fullId || !actionName) {
      return respondVerdict({
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: { code: 'BAD_SERVER_ACTION_ROUTE' } }),
      });
    }

    // no existence probe here: the runner fetches the artifact and answers "can't serve" itself.
    // Store-relative path; `provider` omitted → the app's primary provider (multi-provider SSR
    // will resolve the module's namespace to its provider via the provider catalogs (modules.json))
    return isolateVerdict({
      cacheId: `sa:${fullId}`,
      modules: { [ISOLATE_ENTRY_MODULE]: { store: 'provider-private', path: `modules/${fullId}/${fullId}.js` } },
      // the context's providers go into the isolate AS IS — content access for the actions'
      // transport; the write fence is the trusted module's DI opt-in, not env
      data: { PROVIDER_ORIGIN: context.providerOrigin, PROVIDERS: context.providers },
    });
  }
}
