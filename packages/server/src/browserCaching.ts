// THE BROWSER-CACHING GATE: nothing a host answers may be kept by a browser — or by a proxy in front
// of the host (a client's rewrite) — longer than BROWSER_CACHE_MAX_S, whatever a module, a cache or
// a stored copy says. A copy kept longer cannot be refreshed from our side at all: neither a
// publish nor a reset reaches it. Bounded, never refused: a header mistake in one block must not
// take the page down.
//
// What extends a copy's life is bounded: `max-age`, `s-maxage`, `stale-while-revalidate`,
// `stale-if-error`, an `Expires` further ahead — and a permanent redirect (301, 308) without a
// Cache-Control, which browsers otherwise keep for good.

export const BROWSER_CACHE_MAX_S = 2 * 24 * 60 * 60;

const BOUNDED_DIRECTIVES = new Set(['max-age', 's-maxage', 'stale-while-revalidate', 'stale-if-error']);

/** the Cache-Control value with every lifetime it names bounded to `max` seconds */
export function boundedCacheControl(value: string, max = BROWSER_CACHE_MAX_S): string {
  return value.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf('=');
    const name = (at === -1 ? part : part.slice(0, at)).trim().toLowerCase();
    if (at === -1 || !BOUNDED_DIRECTIVES.has(name)) return part;
    const seconds = Number(part.slice(at + 1).trim().replace(/^"|"$/g, ''));
    // an unreadable lifetime is no lifetime: zero
    return `${name}=${Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.floor(seconds), max) : 0}`;
  }).join(', ');
}

/** the response as it may leave the host: unchanged when it already keeps within the bound */
export function withBoundedBrowserCaching(response: Response, now = Date.now(), max = BROWSER_CACHE_MAX_S): Response {
  const control = response.headers.get('cache-control');
  const bounded = control === null ? null : boundedCacheControl(control, max);
  const expires = response.headers.get('expires');
  // an Expires that does not parse already means "expired" — only a real far date is bounded
  const expiresAt = expires === null ? Number.NaN : Date.parse(expires);
  const expiresTooFar = Number.isFinite(expiresAt) && expiresAt > now + max * 1000;
  const permanentUnbounded = control === null && (response.status === 301 || response.status === 308);
  if (bounded === control && !expiresTooFar && !permanentUnbounded) return response;
  const headers = new Headers(response.headers);
  if (bounded !== null) headers.set('cache-control', bounded);
  if (permanentUnbounded) headers.set('cache-control', `max-age=${max}`);
  if (expiresTooFar) headers.set('expires', new Date(now + max * 1000).toUTCString());
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
