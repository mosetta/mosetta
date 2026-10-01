// The browser-caching gate: no answer leaves a host keepable longer than two days — bounded, never
// refused.
import { describe, expect, it } from 'vitest';
import { BROWSER_CACHE_MAX_S, boundedCacheControl, withBoundedBrowserCaching } from '../../server/src/browserCaching';

const DAY = 24 * 60 * 60;

describe('the browser-caching gate', () => {
  it('bounds every lifetime a Cache-Control names, and leaves the rest as it was', () => {
    expect(BROWSER_CACHE_MAX_S).toBe(2 * DAY);
    expect(boundedCacheControl('public, max-age=31536000, immutable')).toBe(`public, max-age=${2 * DAY}, immutable`);
    expect(boundedCacheControl('s-maxage=999999, stale-while-revalidate=86400000, stale-if-error=1e12'))
      .toBe(`s-maxage=${2 * DAY}, stale-while-revalidate=${2 * DAY}, stale-if-error=${2 * DAY}`);
    expect(boundedCacheControl('no-cache, max-age=300')).toBe('no-cache, max-age=300');
    expect(boundedCacheControl('max-age="600"')).toBe('max-age=600');
    expect(boundedCacheControl('max-age=forever'), 'an unreadable lifetime is none').toBe('max-age=0');
  });

  it('a response within the bound passes untouched; one beyond it is bounded, body and status kept', async () => {
    const fine = new Response('ok', { headers: { 'cache-control': 'public, max-age=600' } });
    expect(withBoundedBrowserCaching(fine)).toBe(fine);
    const none = new Response('ok');
    expect(withBoundedBrowserCaching(none), 'no Cache-Control is nothing to bound').toBe(none);

    const long = withBoundedBrowserCaching(new Response('page', { status: 203, headers: { 'cache-control': 'max-age=31536000', 'x-own': '1' } }));
    expect(long.headers.get('cache-control')).toBe(`max-age=${2 * DAY}`);
    expect(long.status).toBe(203);
    expect(long.headers.get('x-own')).toBe('1');
    expect(await long.text()).toBe('page');
  });

  it('bounds a far Expires and a permanent redirect nobody bounded', () => {
    const now = Date.UTC(2026, 9, 1);
    const far = withBoundedBrowserCaching(new Response('x', { headers: { expires: new Date(now + 365 * DAY * 1000).toUTCString() } }), now);
    expect(Date.parse(far.headers.get('expires')!)).toBe(now + 2 * DAY * 1000);
    const broken = new Response('x', { headers: { expires: '0' } });
    expect(withBoundedBrowserCaching(broken, now), 'an unparsable Expires already means expired').toBe(broken);

    const moved = withBoundedBrowserCaching(Response.redirect('https://acme.mosetta.app/', 301));
    expect(moved.status).toBe(301);
    expect(moved.headers.get('location')).toBe('https://acme.mosetta.app/');
    expect(moved.headers.get('cache-control')).toBe(`max-age=${2 * DAY}`);
    const found = Response.redirect('https://acme.mosetta.app/', 302);
    expect(withBoundedBrowserCaching(found), 'a temporary redirect is not kept anyway').toBe(found);
  });
});
