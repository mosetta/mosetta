// Declarative caching contract and wire Cache-Control codecs for read-only ServerActions.
// Shared across `@mosetta/server-action` (server, client) and `@mosetta/server` (`FactoryGate`).

/** Client-side browser cache policy for a read-only server action. */
export interface IServerActionClientCache {
  readonly ttlSec: number;
  readonly swrSec?: number;
}

/** Shared server-side response cache policy for a public, non-personalized read-only server action. */
export interface IServerActionServerCache {
  readonly ttlSec: number;
}

/** Normalized declarative cache policy for a server action (`client`, `server`, or both). */
export interface IServerActionCacheConfig {
  readonly client?: IServerActionClientCache;
  readonly server?: IServerActionServerCache;
}

/** Declarative `cache` option accepted on `@DiServerAction` (`'none'` by default). */
export type TServerActionCache = 'none' | IServerActionCacheConfig;

/** Upper bound for declared action cache lifetimes (2 days, aligned with browser caching gate). */
export const MAX_ACTION_CACHE_TTL_SEC = 2 * 24 * 60 * 60;

/** Formats a `private` browser `Cache-Control` header for a `cache.client` declaration. */
export function formatClientActionCacheControl(client: IServerActionClientCache): string {
  const maxAge = Math.max(1, Math.min(MAX_ACTION_CACHE_TTL_SEC, Math.floor(client.ttlSec)));
  const swr = client.swrSec !== undefined ? Math.max(0, Math.min(MAX_ACTION_CACHE_TTL_SEC, Math.floor(client.swrSec))) : 0;
  return swr > 0
    ? `private, max-age=${maxAge}, stale-while-revalidate=${swr}`
    : `private, max-age=${maxAge}`;
}

function parseDirectiveSeconds(directives: readonly string[], name: string): number | undefined {
  const prefix = `${name}=`;
  const matched = directives.find((part) => part.startsWith(prefix));
  if (!matched) return undefined;
  const raw = matched.slice(prefix.length).trim().replace(/^"|"$/g, '');
  if (!/^\d+$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? seconds : undefined;
}

/** Parses `Cache-Control` on a `200 OK` server-action response into a client cache policy, or `null`. */
export function parseClientActionCacheControl(header: string | null): IServerActionClientCache | null {
  if (!header) return null;
  const directives = header.toLowerCase().split(',').map((part) => part.trim()).filter(Boolean);
  if (directives.some((part) => /^(?:no-store|no-cache)(?:\s*=|$)/.test(part))) return null;
  const ttlSec = parseDirectiveSeconds(directives, 'max-age');
  if (ttlSec === undefined || ttlSec <= 0) return null;
  const swrSec = parseDirectiveSeconds(directives, 'stale-while-revalidate');
  return swrSec !== undefined && swrSec > 0 ? { ttlSec, swrSec } : { ttlSec };
}
