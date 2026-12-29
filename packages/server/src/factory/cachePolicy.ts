// Public vs private HTML caching policy, strict public SSR header allowlist, and ETag/304 helpers.
import { RedirectPolicy } from '@mosetta/core/internal';
import { languageOfPath } from '@mosetta/content/i18n-host';
import type { ISiteManifest, ISiteManifestRoute } from '@mosetta/content/manifest';
import { isEntryTransitivelyPrivate } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { DEGRADED_HEADER, RECOMPOSE_REFS_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import { formatTileId, parseBlueprintRef } from '@mosetta/runtime/naming';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { SITE_HEADER } from '@mosetta/server-action/core';
import { languagesOfConfig } from '../internal/httpHelpers';
import { PatternRouter } from '../Router';
import type { TTileDescriptors } from '../scriptEntries';
import { PUBLIC_ORIGIN_HEADER, SITE_ICON_HEADER } from '../seo';
import type { IRedirectPolicyEnv } from '../types';
import { inwardHeaders, MATCHED_PAGE_HEADER, MATCHED_ROUTE_HEADER, PRIVATE_PAGE_HEADER, RENDER_CONTROL_HEADER } from './boundaryHeaders';

const routeMatcher = new PatternRouter();

const PUBLIC_SITE_ALLOWLIST = [
  'accept',
  'accept-language',
  PUBLIC_ORIGIN_HEADER,
  SITE_ICON_HEADER,
] as const;

const encoder = new TextEncoder();

/**
 * Strict fail-safe allowlist of headers allowed into a `public` SSR site isolate.
 * Guarantees `Cookie`, `Authorization`, `IDENTITY_HEADER`, and arbitrary custom headers never reach public SSR.
 */
export function publicSiteInwardHeaders(from: Headers): Headers {
  const headers = new Headers();
  for (const name of PUBLIC_SITE_ALLOWLIST) {
    const value = from.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/**
 * Forwarded headers for a `private` site page: preserves application cookies, `Authorization`,
 * `IDENTITY_HEADER`, and custom headers while stripping host-only cookies and internal routing headers.
 */
export function privateSiteInwardHeaders(from: Headers): Headers {
  const headers = inwardHeaders(from);
  headers.delete(SITE_HEADER);
  headers.delete(PROJECT_ACCESS_HEADER);
  return headers;
}

/** Deterministic weak ETag (`W/"<24-hex>"`) derived from the canonical cache-key string. */
export async function weakEtagOf(seed: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(seed)));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `W/"${hex}"`;
}

function normalizeEtagValue(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

/** Weak ETag comparison per RFC 9110 §8.8.3.2 (supports `*` and comma-separated lists). */
export function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const target = normalizeEtagValue(etag);
  if (!target.startsWith('"') || !target.endsWith('"')) return false;
  for (const candidate of trimmed.split(',')) {
    const token = candidate.trim();
    if (token === '*') return true;
    if (normalizeEtagValue(token) === target) return true;
  }
  return false;
}

/** True for HTML documents and JSON document-mode page payloads (`?__mosetta_doc=1`). */
export function isHtmlOrDocument(response: Response): boolean {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  return contentType.includes('text/html') || response.headers.get('x-mosetta-document') === '1';
}

/** Builds a zero-body `304 Not Modified` response preserving validator, cache-control, and route trace headers. */
export function notModifiedResponse(source: Headers): Response {
  const headers = new Headers();
  for (const name of ['etag', 'cache-control', RENDER_CONTROL_HEADER, MATCHED_ROUTE_HEADER, MATCHED_PAGE_HEADER]) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(null, { status: 304, headers });
}

/** Stamps `Cache-Control: private, no-store` (preserving `no-store` on 3xx redirects) and removes any ETag. */
export function markPrivateNoStoreResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  const isNoStoreRedirect = response.status >= 300 && response.status < 400 && headers.get('cache-control') === 'no-store';
  if (!isNoStoreRedirect) headers.set('cache-control', 'private, no-store');
  headers.delete('etag');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function freshnessSeconds(headers: Headers): number {
  const directives = (headers.get('cache-control') ?? '').toLowerCase().split(',').map((part) => part.trim());
  if (directives.some((part) => /^(?:private|no-store|no-cache)(?:\s*=|$)/.test(part))) return 0;
  const getLifetime = (name: string): number | undefined => {
    const values = directives.filter((part) => part.split('=')[0].trim() === name);
    if (!values.length) return undefined;
    const value = values[0].slice(name.length).trim().match(/^=\s*(?:"(\d+)"|(\d+))$/);
    return values.length === 1 && value ? Number(value[1] ?? value[2]) : 0;
  };
  const date = Date.parse(headers.get('date') ?? '');
  const age = Math.max(Number(headers.get('age') ?? 0), Number.isFinite(date) ? Math.floor((Date.now() - date) / 1000) : 0, 0);
  const explicit = getLifetime('s-maxage') ?? getLifetime('max-age');
  const expires = headers.get('expires');
  if (explicit === undefined && expires !== null) return Math.min(600, Math.floor((Date.parse(expires) - Date.now()) / 1000));
  return Math.min(600, (explicit ?? 600) - age);
}

function hasUncacheableVary(headers: Headers): boolean {
  const raw = headers.get('vary');
  if (!raw) return false;
  return raw.split(',').some((part) => {
    const name = part.trim().toLowerCase();
    return Boolean(name) && name !== 'accept-encoding';
  });
}

/** Shared-cache freshness TTL in seconds; 0 when the response must not enter the shared HTML cache. */
export function sharedFreshness(answer: Response): number {
  const headers = answer.headers;
  if (answer.status !== 200 || headers.has(RECOMPOSE_REFS_HEADER)
    || headers.has(SITE_ENGINE_HEADER) || headers.has(DEGRADED_HEADER) || headers.has('set-cookie')
    || hasUncacheableVary(headers)) return 0;
  return freshnessSeconds(headers);
}

function hasPrivateTileInCatalog(
  entry: { readonly root?: string; readonly refs: readonly string[] },
  catalog: TTileDescriptors,
): boolean {
  const refs = entry.root ? [entry.root, ...entry.refs] : entry.refs;
  for (const ref of refs) {
    if (catalog[ref]?.private === true) return true;
    const parsed = parseBlueprintRef(ref);
    if (parsed && catalog[formatTileId(parsed)]?.private === true) return true;
  }
  return false;
}

export interface IRoutePrivacyInput {
  readonly request: Request;
  readonly url: URL;
  readonly preview: boolean;
  readonly hasOverride: boolean;
  readonly hasViewKey: boolean;
  readonly manifest: ISiteManifest | null | undefined;
  readonly roots: IBlueprintManifest | null | undefined;
  readonly catalog: TTileDescriptors | null | undefined;
}

export function matchedSiteRoute(input: IRoutePrivacyInput): ISiteManifestRoute | null {
  const { manifest } = input;
  if (input.preview || !manifest?.routes.length) return null;
  const routeUrl = new URL(input.url);
  routeUrl.pathname = languageOfPath(input.url.pathname, languagesOfConfig(manifest.config)).pathname;
  return routeMatcher.resolve(manifest.routes, routeUrl)?.route ?? null;
}

function isEntryPrivateWithCatalog(entry: unknown, catalog: TTileDescriptors | null | undefined): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const candidate = entry as { readonly root?: string; readonly refs?: readonly string[]; readonly private?: unknown };
  if (candidate.private === true) return true;
  return Boolean(catalog && Array.isArray(candidate.refs) && hasPrivateTileInCatalog({ root: candidate.root, refs: candidate.refs }, catalog));
}

function isMatchedRoutePrivate(input: IRoutePrivacyInput, route: ISiteManifestRoute): boolean {
  if (route.private === true) return true;
  const pageEntry = input.roots?.pages[route.name] ?? input.manifest?.roots.pages[route.name];
  if (!pageEntry) return false;
  const prefabRoots = input.roots?.prefabs ?? input.manifest?.roots.prefabs ?? {};
  return isEntryTransitivelyPrivate(pageEntry, prefabRoots, {
    namespace: input.manifest?.config.namespace,
    isEntryPrivate: (candidate) => isEntryPrivateWithCatalog(candidate, input.catalog),
  });
}

/**
 * Classifies a site-page request as `private` (`true`) or `public` (`false`) before running the isolate.
 * Private: previews, palette draft overrides, view-scoped hosts, host-asserted editing
 * surfaces, routes marked `private: true` in `manifest.json`, or routes containing a `private: true` tile.
 */
export function isPrivateSiteRoute(input: IRoutePrivacyInput, route = matchedSiteRoute(input)): boolean {
  if (input.preview || input.hasOverride || input.hasViewKey) return true;
  if (input.request.headers.get(PRIVATE_PAGE_HEADER) === '1') return true;
  return Boolean(route && isMatchedRoutePrivate(input, route));
}

/** Defense-in-depth site redirect validation at the FactoryGate boundary (fail-closed). */
export function guardSiteRedirectResponse(request: Request, answer: Response, policy: IRedirectPolicyEnv | null | undefined): Response {
  const location = answer.headers.get('location');
  if (!location || !RedirectPolicy.isValidStatus(answer.status)) return answer;
  const requestOrigin = new URL(request.url).origin;
  const decision = RedirectPolicy.evaluate(location, {
    requestOrigin,
    canonicalOrigin: policy?.canonicalOrigin ?? request.headers.get(PUBLIC_ORIGIN_HEADER),
    authOrigin: policy?.authOrigin,
    allowedOrigins: policy?.allowedOrigins,
    allowLocalhost: RedirectPolicy.isLocalhostOrigin(requestOrigin),
  });
  if (decision.allowed) return answer;
  void answer.body?.cancel().catch(() => undefined);
  console.warn('[mosetta factory gate] blocked disallowed site redirect', { reason: decision.reason });
  return new Response('mosetta factory gate: disallowed redirect target', {
    status: 500,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Classify the route against the exact roots and catalog selected for this render. */
export function siteLinePolicy(
  policy: IRoutePrivacyInput,
  route = matchedSiteRoute(policy),
): { isPrivate: boolean; variantIds?: readonly string[] } {
  return { isPrivate: isPrivateSiteRoute(policy, route), variantIds: route?.variants };
}
