import { extractPackageVersionsFromRefs } from '@mosetta/core/catalog';
import type { IDisabledExtension } from '@mosetta/core/internal';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { ISiteManifest } from '@mosetta/content/manifest';
import type { ILineInstruction } from '@mosetta/router/core';
import { BLOCK_GIVEN_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, HostContextCodec, serverActionRoute, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import type { IBlock, IDescribedAction, IServerActionCacheConfig, TActionCapability } from '@mosetta/server-action/core';
import type { IStoreConnector, StoreConnectors } from '@mosetta/stores';
import type { BlockReader } from '../blockReader';
import { blockFitsModule } from '../blockReader';
import { jsonErrorResponse } from '../internal/httpHelpers';
import type { LruCache } from '../internal/lruCache';
import type { IPreviewOverride, TOverrides } from '../previewOverride';
import type { ServerTiming } from '../serverTiming';
import { ACTION_ROUTE_PREFIX, actionLineInstruction, defaultRootRendererOf, disabledDistributionsOf, manifestAtLatestTools, normalizedSiteUrl, parseServerActionRoute, siteLineInstruction, siteLineSet } from '../siteComposition';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { disabledExtensionsOf } from '../ssr/extensions';
import { actionCallOf, endpointCallOf, ledEndpoint, matchEndpoint, offersOf, serverToolLeadOf, servicesOffered } from '../siteEndpoints';
import type { IMatchedEndpoint } from '../siteEndpoints';
import type { IResponseCache } from '../types';
import { actionBundleFor } from './actionBundle';
import type { IActionBundle } from './actionBundle';
import { serviceHandOver } from './gateTelemetry';
import { checkActionVersionAllowed, isRetiredActionVersion, neededVersionsFromRoots, retiredActionVersionResponse, retiredVersionsOf } from './actionVersionGate';
import { siteLinePolicy } from './cachePolicy';
import type { LineRunner } from './lineRunner';
import { EMPTY_FTD, text } from './shared';
import type { IGrants, StoreResolver } from './shared';
import { ignoredQueryOfManifest } from './siteKnowledge';
import type { SiteKnowledge } from './siteKnowledge';

/** STAGE 1's answer: the site a request is for */
export interface ISiteAsked {
  readonly selector: string;
  readonly registry: readonly IStoreConnector[];
  readonly manager: StoreConnectors;
  readonly resolver: StoreResolver;
  readonly override: IPreviewOverride | null;
  readonly tab: IPreviewOverride | null;
  readonly epoch: string;
  readonly generation: string | null;
  readonly manifest?: ISiteManifest | null;
}

/** STAGE 2's answer: where the request goes */
export interface ILineChosen {
  readonly iso: ILineInstruction;
  readonly url: URL;
  readonly preview: boolean;
  readonly isPrivate?: boolean;
  readonly variantIds?: readonly string[];
  readonly variants?: string;
  readonly variantPreview?: boolean;
  readonly address: string;
  readonly disabled: readonly string[];
  readonly vouched: string | null;
  readonly block: IBlock | null;
  readonly endpointWord: string | null;
  readonly call?: { readonly url: string; readonly method: string; readonly body: string | null };
  readonly actionName?: string | null;
  readonly actionDescribed?: boolean;
  readonly actionCapabilities?: readonly TActionCapability[];
  readonly actionOptionalCapabilities?: readonly TActionCapability[];
  readonly actionCache?: IServerActionCacheConfig | null;
  readonly actionRemote?: boolean;
  readonly actionBundle?: IActionBundle | null;
}

/** Shared collaborators passed from `FactoryGate` into pipeline stage helpers. */
export interface IGateDeps {
  readonly scope: string;
  readonly mosaicCache: IResponseCache | null;
  readonly knowledge: SiteKnowledge;
  readonly lines: LineRunner;
  readonly blocks: BlockReader;
  readonly engines: LruCache<string, string>;
}

type TBaseChosen = Omit<ILineChosen, 'iso' | 'block' | 'endpointWord'>;

/** Builds a site line instruction for a project engine (live or preview). */
export async function buildSiteLine(
  deps: IGateDeps,
  options: {
    readonly site: ISiteAsked;
    readonly preview: boolean;
    readonly engine: string | null;
    readonly url: URL;
    readonly disabled: readonly string[];
    readonly disabledExtensions?: readonly IDisabledExtension[];
    readonly readAlready?: IBlueprintManifest | null;
  },
): Promise<{ iso: ILineInstruction; roots: IBlueprintManifest; catalog: IFactoryTileDescriptor['catalog'] } | Response> {
  const { site, preview, engine, url, disabled, disabledExtensions = [], readAlready } = options;
  const written = readAlready !== undefined
    ? readAlready
    : await deps.knowledge.blueprintManifestFor(site.manager, site.selector, site.generation);
  const neededVersions = preview ? null : neededVersionsFromRoots(written);
  const read = await deps.knowledge.tileDescriptorFor({
    manager: site.manager, registry: site.registry, selector: site.selector,
    epoch: site.epoch, override: site.override, neededVersions,
  });
  const snap = read ?? EMPTY_FTD;
  if (!written) return text(503, 'mosetta factory gate: the content store did not answer — try again');
  const roots = manifestAtLatestTools(written, snap.catalog, snap.overrides);
  const chosen = engine ?? defaultRootRendererOf(roots) ?? (preview ? await deps.knowledge.previewRootRenderer(site.manager, url, snap.catalog) : null);
  if (!chosen) return text(404, 'mosetta factory gate: nothing is published here');
  const iso = siteLineInstruction({
    engine: chosen,
    preview,
    set: siteLineSet(roots, snap, chosen, disabled, disabledExtensions),
    registry: site.registry,
    snap,
    disabled,
    disabledExtensions,
    ...(site.override && snap.overrides ? { override: { key: site.override.key, overrides: snap.overrides, look: site.tab?.key ?? null } } : {}),
  });
  return { iso, roots, catalog: snap.catalog };
}

async function serveActionOffers(
  deps: IGateDeps,
  ctx: { readonly site: ISiteAsked; readonly disabled: readonly string[]; readonly timing: ServerTiming },
): Promise<Response> {
  const snap = await ctx.timing.measure('catalog', () => deps.knowledge.tileDescriptorFor({
    manager: ctx.site.manager, registry: ctx.site.registry, selector: ctx.site.selector,
    epoch: ctx.site.epoch, neededVersions: new Map(),
  }));
  if (!snap) return text(503, 'mosetta factory gate: the catalogs did not answer — try again');
  const services = servicesOffered(snap.entities, (id) => snap.privateTileHostOf?.has(id) ?? false);
  return new Response(JSON.stringify({ modules: offersOf(snap.offers ?? new Map(), ctx.disabled), ...(services.length ? { services } : {}) }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function describedActionOf(snap: IFactoryTileDescriptor | null, fullId: string, actionName: string): IDescribedAction | null {
  if (!snap?.offers || !fullId || !actionName) return null;
  return snap.offers.get(fullId)?.actions.find((action) => action.name === actionName) ?? null;
}

function actionNeedsBlockSettings(described: IDescribedAction | null): boolean {
  // Safe legacy fallback: pre-capability manifests omit `capabilities` on described actions.
  if (!described || described.capabilities === undefined) return true;
  return described.capabilities.includes('block.settings')
    || Boolean(described.optionalCapabilities?.includes('block.settings'));
}

function actionMetaOf(actionName: string, described: IDescribedAction | null): Pick<ILineChosen, 'actionName' | 'actionDescribed' | 'actionCapabilities' | 'actionOptionalCapabilities' | 'actionCache' | 'actionRemote'> {
  return {
    actionName: actionName || null,
    ...(described ? { actionDescribed: true } : {}),
    ...(described?.capabilities !== undefined ? { actionCapabilities: described.capabilities } : {}),
    ...(described?.optionalCapabilities?.length ? { actionOptionalCapabilities: described.optionalCapabilities } : {}),
    ...(described?.cache ? { actionCache: described.cache } : {}),
    ...(described?.remote !== undefined ? { actionRemote: described.remote } : {}),
  };
}

async function resolveEndpointLine(
  deps: IGateDeps,
  ctx: {
    readonly request: Request;
    readonly site: ISiteAsked;
    readonly grants: IGrants;
    readonly timing: ServerTiming;
    readonly chosen: TBaseChosen;
    readonly matched: IMatchedEndpoint;
  },
): Promise<ILineChosen | Response> {
  const { request, site, grants, timing, chosen, matched } = ctx;
  const snap = await timing.measure('catalog', () => deps.knowledge.tileDescriptorFor({
    manager: site.manager, registry: site.registry, selector: site.selector, epoch: site.epoch,
    neededVersions: extractPackageVersionsFromRefs([matched.entry.module]),
  }));
  const endpoint = ledEndpoint(matched, serverToolLeadOf(snap?.catalog ?? {}, snap?.privateTileHostOf?.keys() ?? []));
  const { module, kind } = endpoint.entry;
  if (isRetiredActionVersion(module, retiredVersionsOf(request.headers))) {
    return retiredActionVersionResponse(module);
  }
  const actionName = (kind === 'action' ? endpoint.entry.action : endpoint.entry.handler) ?? '';
  const path = serverActionRoute(module, actionName);
  const iso = actionLineInstruction(path, site.registry, chosen.disabled, grants.actions, snap);
  if (iso instanceof Response) return iso;
  const actionBundle = actionBundleFor(module, snap);
  if (kind !== 'action') {
    return { ...chosen, iso, actionBundle, block: null, endpointWord: HostContextCodec.encodeEndpoint(endpointCallOf(endpoint)) };
  }
  const described = describedActionOf(snap, module, actionName);
  return { ...chosen, iso, actionBundle, block: null, endpointWord: null, call: actionCallOf(request, chosen.url, path), ...actionMetaOf(actionName, described) };
}

async function readActionBlock(
  deps: IGateDeps,
  ctx: { readonly request: Request; readonly site: ISiteAsked; readonly timing: ServerTiming; readonly fullId: string; readonly overrides?: TOverrides },
): Promise<IBlock | null> {
  const from = ctx.request.headers.get(BLOCK_ORIGIN_HEADER);
  const content = from ? ctx.site.manager.pick('content', 'get') : null;
  if (!from || !content) return null;
  let { generation, manifest } = ctx.site;
  if (deps.mosaicCache !== null && manifest === undefined) {
    const read = await ctx.timing.measure('generation', () => deps.knowledge.siteManifestFor({ manager: ctx.site.manager, selector: ctx.site.selector, useConditional: true }));
    generation = read.generation;
    manifest = read.manifest;
  }
  return ctx.timing.measure('block', () => deps.blocks.read(from, ctx.fullId, (key) => content.get(key), {
    store: ctx.site.selector, draftAccess: ctx.request.headers.get(DRAFT_ACCESS_HEADER) === '1',
    generation, manifest: manifest ?? undefined, overrides: ctx.overrides,
  }));
}

async function resolveWrittenManifest(deps: IGateDeps, site: ISiteAsked, preview: boolean): Promise<IBlueprintManifest | null | undefined> {
  if (site.manifest !== undefined) return site.manifest ? site.manifest.roots : null;
  if (preview) return undefined;
  return deps.knowledge.blueprintManifestFor(site.manager, site.selector, site.generation);
}

async function resolveActionLine(
  deps: IGateDeps,
  ctx: { readonly request: Request; readonly site: ISiteAsked; readonly grants: IGrants; readonly timing: ServerTiming; readonly chosen: TBaseChosen },
): Promise<ILineChosen | Response> {
  const { request, site, grants, timing, chosen } = ctx;
  const parsed = parseServerActionRoute(chosen.url.pathname);
  const fullId = parsed?.fullId ?? '';
  const actionName = parsed?.actionName ?? '';
  if (request.headers.has(SERVICE_CALL_HEADER)) {
    return serviceHandOver(await readActionBlock(deps, { request, site, timing, fullId }));
  }
  if (request.method !== 'POST') {
    return jsonErrorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, { allow: 'POST' });
  }
  const snap = await timing.measure('catalog', () => deps.knowledge.tileDescriptorFor({
    manager: site.manager, registry: site.registry, selector: site.selector, epoch: site.epoch,
    override: site.override, neededVersions: fullId ? extractPackageVersionsFromRefs([fullId]) : new Map(),
  }));
  const iso = actionLineInstruction(chosen.url.pathname, site.registry, chosen.disabled, grants.actions, snap);
  if (iso instanceof Response) return iso;
  const versionCheck = await checkActionVersionAllowed({
    request, fullId, snap, hasOverride: site.override !== null, hasPreviewToken: chosen.preview,
    readManifest: () => resolveWrittenManifest(deps, site, false),
    readDraftBlock: (overrides) => readActionBlock(deps, { request, site, timing, fullId, overrides }),
  });
  if (!versionCheck.allowed) return versionCheck.response;
  const described = describedActionOf(snap, fullId, actionName);
  const meta = { ...actionMetaOf(actionName, described), actionBundle: actionBundleFor(fullId, snap) };
  if (!actionNeedsBlockSettings(described)) return { ...chosen, iso, block: null, endpointWord: null, ...meta };
  if (versionCheck.block !== undefined) return { ...chosen, iso, block: versionCheck.block, endpointWord: null, ...meta };
  const given = request.headers.get(BLOCK_GIVEN_HEADER);
  if (given !== null) {
    const block = HostContextCodec.parseBlock(given);
    return { ...chosen, iso, block: block && blockFitsModule(block.reference, fullId) ? block : null, endpointWord: null, ...meta };
  }
  const block = await readActionBlock(deps, { request, site, timing, fullId, overrides: snap?.overrides });
  return { ...chosen, iso, block, endpointWord: null, ...meta };
}

async function normalizedRequestUrl(deps: IGateDeps, site: ISiteAsked, asked: URL): Promise<URL> {
  if (asked.pathname.startsWith(ACTION_ROUTE_PREFIX)) return asked;
  const ignored = site.manifest !== undefined
    ? ignoredQueryOfManifest(site.manifest)
    : await deps.knowledge.ignoredQueryFor(site.manager, site.selector, site.generation);
  return normalizedSiteUrl(asked, ignored);
}

function routeAddressOf(options: { readonly scope: string; readonly site: ISiteAsked; readonly preview: boolean; readonly pathname: string }): string {
  const mode = options.preview ? 'preview' : 'live';
  const overridePart = options.site.override ? `:ov=${options.site.override.key}` : '';
  return `${options.scope}|${options.site.selector}:${options.site.epoch}:${mode}${overridePart}:${options.pathname}`;
}

/** STAGE 2 — routes the request to offers, a site endpoint, a server action, or the site line. */
export async function chooseLineFor(
  deps: IGateDeps,
  ctx: { readonly request: Request; readonly site: ISiteAsked; readonly grants: IGrants; readonly timing: ServerTiming },
): Promise<ILineChosen | Response> {
  const { request, site, grants, timing } = ctx;
  const asked = new URL(request.url);
  const action = asked.pathname.startsWith(ACTION_ROUTE_PREFIX);
  const url = await normalizedRequestUrl(deps, site, asked);
  const reads = request.method === 'GET' || request.method === 'HEAD';
  const preview = reads && url.searchParams.has('previewToken');
  const address = routeAddressOf({ scope: deps.scope, site, preview, pathname: url.pathname });
  const disabled = disabledDistributionsOf(request.headers);
  const disabledExtensions = disabledExtensionsOf(request.headers);
  const chosen: TBaseChosen = { url, preview, address, disabled, vouched: !action && !preview ? site.generation : null };

  if (action && url.pathname === ACTION_ROUTE_PREFIX) {
    return reads
      ? serveActionOffers(deps, { site, disabled, timing })
      : jsonErrorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'GET or HEAD required' }, { allow: 'GET, HEAD' });
  }
  if (action) return resolveActionLine(deps, { request, site, grants, timing, chosen });
  const written = await resolveWrittenManifest(deps, site, preview);
  const matched = !preview && written ? matchEndpoint(written, url) : null;
  if (matched) return resolveEndpointLine(deps, { request, site, grants, timing, chosen, matched });
  const engine = site.override ? null : (deps.engines.peek(address) ?? null);
  const line = await timing.measure('route', () => buildSiteLine(deps, { site, preview, engine, url, disabled, disabledExtensions, readAlready: written }));
  if (line instanceof Response) return line;
  const policy = siteLinePolicy({
    request, url, preview, hasOverride: site.override !== null, hasViewKey: Boolean(grants.viewKey),
    manifest: site.manifest, roots: line.roots, catalog: line.catalog,
  });
  return { ...chosen, iso: line.iso, ...policy, block: null, endpointWord: null };
}
