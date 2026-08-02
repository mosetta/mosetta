import type { IPublishedRoute } from '@distrojs/content/paths';

// Exact-pattern routing: a route whose `pattern` equals the path; else the first one as the SPA
// catch-all (client-side routing). Parametric routes ({var}/{...rest}) will be a different router.
//
// The route table arrives as a LISTING of published pages — so matching never reads page
// documents: the pattern lives in the entry's key. Listing order is normalized by sorting
// (`sortRoutes`), so the "first" catch-all does not depend on the store's traversal order.
export class PatternRouter {
  resolve(routes: readonly IPublishedRoute[], path: string): IPublishedRoute | null {
    return routes.find((r) => r.pattern === path) ?? routes[0] ?? null;
  }
}
