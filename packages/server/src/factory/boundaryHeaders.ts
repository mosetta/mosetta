import { PASSPORT_COOKIE } from './variantPassport';
import { isDepId, parseTileArtifactPath, parseTileId, tileArtifactPath } from '@mosetta/runtime/naming';
import { CONTENT_GENERATION_HEADER, DEGRADED_HEADER, RECOMPOSE_REFS_HEADER, RECOMPOSED_HEADER, SITE_ENGINE_HEADER } from '@mosetta/router/core';
import type { ILineInstruction } from '@mosetta/router/core';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, DESCRIBE_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, IDENTITY_COOKIE_PREFIX, DEV_SESSION_COOKIE, SERVICE_CALL_HEADER, SESSION_COOKIE } from '@mosetta/server-action/core';
import { TRACE_ID_HEADER } from '@mosetta/telemetry-core';
import type { TStoreIntent } from '@mosetta/stores';
import { PREVIEW_OVERRIDE_HEADER } from '../previewOverride';
import { graphOf } from '../scriptEntries';
import { SITE_PREFIX, SITE_PREVIEW_PREFIX } from '../siteComposition';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { RETIRED_VERSIONS_HEADER } from './actionVersionGate';

export const COMPAT_DATE = '2024-11-01';
export const COMPAT_FLAGS = ['nodejs_compat', 'enable_nodejs_fs_module', 'enable_nodejs_os_module', 'enable_request_signal'];

export const PROVIDER_HEADER = 'x-mosetta-provider';
export const ARTIFACT_LRU = 256;
export const RECOMPOSE_REFS_MAX_BYTES = 64 * 1024;
export const RECOMPOSE_REFS_MAX = 256;
export const COMPOSE_WAIT_MS = 15_000;
export const BLOCK_WORD_MAX = 48 * 1024;

export const CACHEABLE_ID_RE = /^(?!.*\.\.)(shell:[A-Za-z0-9_.-]+:\d+(\+(?:@[A-Za-z0-9_-]+\/)?[A-Za-z0-9_.-]+@\d+)*(~l[a-z0-9]+)?|site:[A-Za-z0-9._@/-]+:[a-z0-9]+)$/;
const SAFE_ASSET_PATH_RE = /^(?!.*\.\.)(?!\/)(?!.*\/\/)[A-Za-z0-9._@/-]+(?<!\/)$/;

function isSafeAssetPath(asset: unknown): asset is string {
  if (typeof asset !== 'string' || !asset || !SAFE_ASSET_PATH_RE.test(asset)) return false;
  return !asset.split('/').some((seg) => seg === '.' || seg === '..');
}

/** Whether `id` is a valid canonical tile or dependency entity ID. */
export function isEntityId(id: string): boolean {
  return parseTileId(id) !== null || isDepId(id);
}

/** Resolve the private descriptor `.json` path for a private `.mjs` (or `.js`) server/ssr module path. */
export function privateDescriptorPathOf(refPath: string): string | null {
  const parsed = parseTileArtifactPath(refPath);
  if (!parsed || (parsed.facet !== 'server' && parsed.facet !== 'ssr') || parsed.version === 'live') return null;
  if (parsed.ext !== 'mjs' && parsed.ext !== 'js') return null;
  return tileArtifactPath(parsed, 'json');
}

export const CACHE_STORE_CONTROL = 'public, max-age=600';
export const ARTIFACT_STORE_CONTROL = 'public, max-age=31536000';
export const RENDER_CONTROL_HEADER = 'x-mosetta-render-cache-control';
export const MATCHED_ROUTE_HEADER = 'x-mosetta-matched-route';
export const MATCHED_PAGE_HEADER = 'x-mosetta-matched-page';
export const VARIANTS_HEADER = 'x-mosetta-variants';
export const VARIANTS_PREVIEW_HEADER = 'x-mosetta-variants-preview';
export const PRIVATE_PAGE_HEADER = 'x-mosetta-private-page';

export const EMPTY_FTD: IFactoryTileDescriptor = { entities: [], catalog: {}, graph: graphOf({}) };

/** a short word for an icon's address — what a cache key carries of it */
export function iconTagOf(icon: string): string {
  let hash = 5381;
  for (let i = 0; i < icon.length; i++) hash = ((hash * 33) ^ icon.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

/** a SITE isolate of a project: its live pages, or the previews of its drafts */
export function isSiteIsolate(iso: ILineInstruction): boolean {
  return iso.cacheId.startsWith(SITE_PREFIX) || iso.cacheId.startsWith(SITE_PREVIEW_PREFIX);
}

/** the LIVE site: kept at the edge, granted the published content only */
export function isLiveSite(iso: ILineInstruction): boolean {
  return iso.cacheId.startsWith(SITE_PREFIX);
}

/** the engine a site isolate is composed with: `site:<engine>:<set>` */
export function engineOf(cacheId: string): string {
  return cacheId.split(':')[1] ?? '';
}

/** a site's identity across its sets: `site:<engine>` — what it learned is kept under it */
export function siteOf(cacheId: string): string {
  return cacheId.split(':').slice(0, 2).join(':');
}

/** an engine a site may hand a page over to: an ssr facet's id */
export function isEngineId(id: string): boolean {
  const parsed = parseTileId(id);
  return parsed !== null && parsed.facet === 'ssr' && parsed.version !== 'live';
}

/** a version tag as Server-Timing shows it: quotes and weak marks off, short */
export function shortTag(tag: string): string {
  return tag.replace(/W\/|"/g, '').split('+').map((part) => part.slice(0, 10)).join('+');
}

/** What a target isolate may do with the stores its instruction names. */
export function modeOfIsolate(iso: ILineInstruction): TStoreIntent {
  return iso.cacheId.startsWith('sa:') ? 'read-write' : 'read';
}

/** Edge-cached hand-over record naming the engine that owns an address. */
export function handOverRecord(engine: string): Response {
  return new Response(engine, { headers: { [SITE_ENGINE_HEADER]: engine, 'Cache-Control': CACHE_STORE_CONTROL } });
}

/** Restores the render's chosen Cache-Control and strips edge cache metadata before serving. */
export function asServed(kept: Response): Response {
  const headers = new Headers(kept.headers);
  const own = headers.get(RENDER_CONTROL_HEADER);
  headers.delete(RENDER_CONTROL_HEADER);
  headers.delete(TRACE_ID_HEADER);
  headers.delete('age');
  headers.delete('last-modified');
  if (own) headers.set('cache-control', own);
  else headers.delete('cache-control');
  return new Response(kept.body, { status: kept.status, statusText: kept.statusText, headers });
}

export interface IPrivateDescriptor {
  readonly id: string;
  readonly integrity?: string;
  readonly assets?: readonly string[];
}

export function asDescriptor(value: unknown): IPrivateDescriptor | null {
  const d = value as { id?: unknown; integrity?: unknown; assets?: unknown };
  if (typeof d?.id !== 'string' || !isEntityId(d.id)) return null;
  if (d.integrity !== undefined && typeof d.integrity !== 'string') return null;
  const assets = d.assets === undefined ? [] : d.assets;
  if (!Array.isArray(assets) || !assets.every(isSafeAssetPath)) return null;
  return { id: d.id, integrity: d.integrity, assets };
}

function boundaryCookie(name: string): boolean {
  return name === PASSPORT_COOKIE || name.startsWith('mosetta-preview.') || name === 'mosetta-look' || name === SESSION_COOKIE || name === DEV_SESSION_COOKIE || name.startsWith(IDENTITY_COOKIE_PREFIX);
}

/** Strips internal routing headers and trust-boundary cookies from an isolate response. */
export function outward(response: Response, passport?: string): Response {
  const cookies = response.headers.getSetCookie();
  const isBoundary = (line: string): boolean => boundaryCookie(line.split(';', 1)[0].split('=', 1)[0].trim());
  const foreign = cookies.some(isBoundary);
  const hasInternal = response.headers.has(DEGRADED_HEADER)
    || response.headers.has(MATCHED_ROUTE_HEADER)
    || response.headers.has(MATCHED_PAGE_HEADER);
  if (!passport && !foreign && !hasInternal) return response;
  const headers = new Headers(response.headers);
  headers.delete(DEGRADED_HEADER);
  headers.delete(MATCHED_ROUTE_HEADER);
  headers.delete(MATCHED_PAGE_HEADER);
  if (foreign) {
    headers.delete('set-cookie');
    for (const line of cookies) if (!isBoundary(line)) headers.append('set-cookie', line);
  }
  if (passport) headers.append('set-cookie', passport);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const INTERNAL_INWARD_HEADERS = [
  VARIANTS_HEADER,
  VARIANTS_PREVIEW_HEADER,
  RECOMPOSED_HEADER,
  SITE_ENGINE_HEADER,
  RECOMPOSE_REFS_HEADER,
  CONTENT_GENERATION_HEADER,
  BLOCK_HEADER,
  BLOCK_GIVEN_HEADER,
  SERVICE_CALL_HEADER,
  DRAFT_ACCESS_HEADER,
  PREVIEW_OVERRIDE_HEADER,
  ENDPOINT_HEADER,
  DESCRIBE_HEADER,
  MATCHED_ROUTE_HEADER,
  MATCHED_PAGE_HEADER,
  PRIVATE_PAGE_HEADER,
  RETIRED_VERSIONS_HEADER,
] as const;

/** Builds request headers safe to forward into an isolate, removing trust-boundary cookies and internal headers. */
export function inwardHeaders(from: Headers): Headers {
  const headers = new Headers(from);
  for (const own of INTERNAL_INWARD_HEADERS) headers.delete(own);
  const kept = (from.get('cookie') ?? '').split(';').map((part) => part.trim())
    .filter((part) => part && !boundaryCookie(part.split('=', 1)[0].trim()));
  if (kept.length) headers.set('cookie', kept.join('; '));
  else headers.delete('cookie');
  return headers;
}
