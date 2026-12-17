import { extractPackageVersionsFromRefs } from '@mosetta/core/catalog';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { isValidPackageName, parseTileId } from '@mosetta/runtime/naming';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, HostContextCodec } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { blockFitsModule } from '../blockReader';
import { jsonErrorResponse } from '../internal/httpHelpers';
import type { TOverrides } from '../previewOverride';
import type { IFactoryTileDescriptor } from '../siteComposition';

/**
 * Palette releases a project has emergency-retired from direct ServerAction invocation
 * (`pkg@ver`, comma-separated). Set strictly by the trusted host; external values are stripped.
 */
export const RETIRED_VERSIONS_HEADER = 'x-mosetta-retired-versions';

/** Validates and canonicalizes one `pkg@ver` retired-version token; returns null when malformed. */
export function parseRetiredVersionEntry(raw: string): string | null {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return null;
  const pkg = trimmed.slice(0, at);
  const version = trimmed.slice(at + 1);
  if (!isValidPackageName(pkg) || version === 'live') return null;
  return parseTileId(`${pkg}@${version}/_/server`) ? `${pkg}@${version}` : null;
}

/** The header's retired `pkg@ver` entries — well-formed, deduplicated, sorted; empty when absent. */
export function retiredVersionsOf(headers: Headers): string[] {
  const raw = headers.get(RETIRED_VERSIONS_HEADER);
  if (!raw) return [];
  const entries = raw.split(',').map(parseRetiredVersionEntry).filter((entry): entry is string => entry !== null);
  return [...new Set(entries)].sort();
}

/** Whether `fullId` belongs to a `pkg@ver` release listed in `retired`. */
export function isRetiredActionVersion(fullId: string, retired: readonly string[]): boolean {
  if (!retired.length) return false;
  const parsed = parseTileId(fullId);
  return parsed !== null && parsed.version !== 'live' && retired.includes(`${parsed.pkg}@${parsed.version}`);
}

/** Extracts `Map<pkg, Set<version>>` referenced by published pages, API endpoints, and prefabs. */
export function neededVersionsFromRoots(written: IBlueprintManifest | null | undefined): Map<string, Set<string>> | null {
  if (!written) return null;
  const refs: string[] = [];
  for (const entry of Object.values(written.pages ?? {})) {
    if (entry.root) refs.push(entry.root);
    if (entry.endpoint?.module) refs.push(entry.endpoint.module);
    for (const ref of entry.refs ?? []) refs.push(ref);
  }
  for (const entry of Object.values(written.prefabs ?? {})) {
    for (const ref of entry.refs ?? []) refs.push(ref);
  }
  return extractPackageVersionsFromRefs(refs);
}

/** Builds the canonical 404 JSON response for an emergency-retired ServerAction version. */
export function retiredActionVersionResponse(fullId: string): Response {
  return jsonErrorResponse(404, { code: 'ACTION_VERSION_RETIRED', name: fullId });
}

/** Builds the canonical 404 JSON response for an unreferenced legacy ServerAction version. */
export function inactiveActionVersionResponse(fullId: string): Response {
  return jsonErrorResponse(404, { code: 'ACTION_VERSION_INACTIVE', name: fullId });
}

export type TActionVersionGateResult
  = | { readonly allowed: true; readonly block?: IBlock | null }
  | { readonly allowed: false; readonly response: Response };

export interface IActionVersionGateContext {
  readonly request: Request;
  readonly fullId: string;
  readonly snap: IFactoryTileDescriptor | null;
  readonly hasOverride: boolean;
  readonly hasPreviewToken: boolean;
  readonly readManifest: () => Promise<IBlueprintManifest | null | undefined>;
  readonly readDraftBlock: (overrides?: TOverrides) => Promise<IBlock | null>;
}

function isLatestOrOverlayVersion(fullId: string, snap: IFactoryTileDescriptor | null): boolean {
  const parsed = parseTileId(fullId);
  if (!parsed || parsed.version === 'live') return true;
  const hostKey = snap?.privateTileHostOf?.get(fullId);
  if (!hostKey) return false;
  if (snap?.sources?.some((source) => source.key === hostKey && source.overlay === true)) return true;
  const latest = snap?.privateLatestOf?.get(hostKey)?.get(parsed.pkg);
  return latest !== undefined && parsed.version === latest;
}

async function resolveDraftBlockForVersion(ctx: IActionVersionGateContext): Promise<IBlock | null> {
  const hasDraftContext = ctx.request.headers.get(DRAFT_ACCESS_HEADER) === '1'
    || ctx.hasOverride
    || ctx.hasPreviewToken;
  if (!hasDraftContext) return null;
  const given = ctx.request.headers.get(BLOCK_GIVEN_HEADER);
  if (given !== null) {
    const block = HostContextCodec.parseBlock(given);
    return block && blockFitsModule(block.reference, ctx.fullId, ctx.snap?.overrides) ? block : null;
  }
  return ctx.readDraftBlock(ctx.snap?.overrides);
}

/**
 * Admits a ServerAction version only if it is NOT retired AND is either:
 * 1) the current `latest` (or active draft overlay) — zero `manifest.json` reads on happy path;
 * 2) referenced by a published page, API endpoint, or prefab in `manifest.json`; or
 * 3) invoked from a verified draft preview block referencing that exact `pkg@ver`.
 */
export async function checkActionVersionAllowed(ctx: IActionVersionGateContext): Promise<TActionVersionGateResult> {
  const retired = retiredVersionsOf(ctx.request.headers);
  if (isRetiredActionVersion(ctx.fullId, retired)) {
    return { allowed: false, response: retiredActionVersionResponse(ctx.fullId) };
  }
  if (isLatestOrOverlayVersion(ctx.fullId, ctx.snap)) {
    return { allowed: true };
  }
  const parsed = parseTileId(ctx.fullId);
  if (!parsed || parsed.version === 'live') return { allowed: true };
  const written = await ctx.readManifest();
  const needed = neededVersionsFromRoots(written);
  if (needed?.get(parsed.pkg)?.has(parsed.version)) {
    return { allowed: true };
  }
  const draftBlock = await resolveDraftBlockForVersion(ctx);
  if (draftBlock) {
    return { allowed: true, block: draftBlock };
  }
  return { allowed: false, response: inactiveActionVersionResponse(ctx.fullId) };
}
