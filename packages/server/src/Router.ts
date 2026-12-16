import type { IRouteMatch } from '@mosetta/core';
import type { IParsedPattern } from '@mosetta/core/internal';
import { compareSpecificity, matchPattern, parsePattern } from '@mosetta/core/internal';
import type { IPublishedRoute } from '@mosetta/content/paths';

// the matcher itself lives in @mosetta/core (the browser re-reads a route on a shallow move);
// re-exported here for the server's own importers
export { compareSpecificity, matchPattern, parsePattern, splitPath } from '@mosetta/core/internal';
export type { IParsedPattern } from '@mosetta/core/internal';

export interface IResolvedRoute<TRoute extends IPublishedRoute = IPublishedRoute> {
  readonly route: TRoute;
  readonly match: IRouteMatch;
}

export class PatternRouter {
  private readonly parsed = new Map<string, IParsedPattern | null>();

  /** the most specific published route matching the URL — or null: an honest 404 */
  resolve<TRoute extends IPublishedRoute = IPublishedRoute>(routes: readonly TRoute[], url: URL | string): IResolvedRoute<TRoute> | null {
    const target = typeof url === 'string' ? new URL(url, 'http://route') : url;
    let best: { parsed: IParsedPattern; resolved: IResolvedRoute<TRoute> } | null = null;
    for (const route of routes) {
      const parsed = this.parse(route.pattern);
      if (!parsed) continue;
      const match = matchPattern(parsed, target);
      if (!match) continue;
      if (!best || compareSpecificity(parsed, best.parsed) < 0) best = { parsed, resolved: { route, match } };
    }
    return best?.resolved ?? null;
  }

  // a malformed pattern (a rest segment in the middle) is not a route — it is skipped, not thrown
  private parse(pattern: string): IParsedPattern | null {
    let parsed = this.parsed.get(pattern);
    if (parsed === undefined) {
      try {
        parsed = parsePattern(pattern);
      } catch {
        // safe: a malformed pattern (e.g. a rest segment in the middle) is skipped rather than throwing
        parsed = null;
      }
      this.parsed.set(pattern, parsed);
    }
    return parsed;
  }
}
