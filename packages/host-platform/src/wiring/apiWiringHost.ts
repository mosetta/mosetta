import { IdentityError } from '@mosetta/identity';
import { AccessPolicy, ProjectAccess } from '@mosetta/server-action/access';
import { IDENTITY_HEADER } from '@mosetta/server-action/core';
import { CodeIoSession } from '@mosetta/server-action/server';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { ConnectorHandle } from '@mosetta/stores';
import { isPlatformReservedPaletteBrand } from '@mosetta/tenancy';
import { apiCodeIoPort, apiEnsurePalette } from '../authorities/apiCodeIo';
import { retryPaletteCatalogue } from '../authorities/paletteRetry';
import { PREVIEW_SHARE_PATH } from '../host/gateKeeper';
import { createStoreForgeCache } from '../palettes/forgeProxy';
import type { IForgeArtifactCache } from '../palettes/forgeProxy';
import { frameworkVersionsOf, paletteTemplate } from '../palettes/paletteRelease';
import { fetchUrlReleasedIds, readStoreReleasedIds } from '../palettes/storeCatalogReader';
import { apiCallerJson } from '../platform/apiAccess';
import type { IApiIdentity } from '../platform/apiAccess';
import { resolveOwnNamespacePaletteOwner } from '../platform/apiAuth';
import { apiPaletteProject, codePublishPhase, paletteTarget, serveApi } from '../platform/apiHost';
import type { IApiHost, IPublishTarget } from '../platform/apiHost';
import { PALETTE_SERVER_VERSIONS_PATH } from '../platform/paletteServerVersionsHttp';
import { runBuildRequest } from '../platform/buildCoordinator';
import type { IPortableSitesConfig } from './apiWiringConfig';
import { assertOkForwardResponse } from './apiWiringReach';
import type { IApiReachNetworkOptions, IPortableApiReady, IPortableCodeReach, IPortableSiteReach } from './apiWiringReach';

const LOOK_HOURS = 24 * 7;
const forgeCaches = new Map<string, IForgeArtifactCache>();

async function resolvePaletteOwner(input: {
  readonly palettes: NonNullable<IPortableApiReady['palettes']>;
  readonly brand: string;
  readonly projectHint?: string;
  readonly isOperator?: () => Promise<boolean>;
}) {
  const { palettes, brand, projectHint, isOperator } = input;
  const existing = await palettes.registry.palette(brand);
  if (!existing) {
    const own = await resolveOwnNamespacePaletteOwner(palettes.registry, brand, projectHint);
    if (own) return own;
  }
  const allowPlatformReserved = !existing && isPlatformReservedPaletteBrand(brand) && isOperator
    ? await isOperator()
    : false;
  return apiPaletteProject(palettes.registry, brand, projectHint, { allowPlatformReserved });
}

async function paletteTargetOf(
  ...args: [
    palettes: NonNullable<IPortableApiReady['palettes']>,
    brand: string,
    projectHint?: string,
    isOperator?: () => Promise<boolean>,
  ]
): Promise<IPublishTarget | null> {
  const [palettes, brand, projectHint, isOperator] = args;
  const project = await resolvePaletteOwner({ palettes, brand, projectHint, isOperator });
  return project ? paletteTarget(palettes.template, brand, project.subdomain) : null;
}

async function releasedIn(target: IPublishTarget): Promise<string[]> {
  const store = target.providers.find((p) => p.store === 'public-code');
  return store ? readStoreReleasedIds(new ConnectorHandle(store)) : [];
}

async function platformReleased(platformCode: string): Promise<string[]> {
  return fetchUrlReleasedIds(platformCode);
}

async function releasedFor(target: IPublishTarget, sites: IPortableSitesConfig | null): Promise<string[]> {
  const own = await releasedIn(target);
  return target.palette && sites ? [...own, ...await platformReleased(sites.platformCode)] : own;
}

async function templateFor(sites: IPortableSitesConfig, brand: string): Promise<Record<string, string> | null> {
  const ids = await platformReleased(sites.platformCode);
  // A host built from source may also serve an unreleased editor SDK. Only pin a
  // published authoring SDK when the exact dependency is in this host's catalog.
  const pin = sites.paletteFrameworkVersion;
  const versions = frameworkVersionsOf(ids);
  if (versions && pin && ids.includes(`deps/@mosetta/react@${pin}`)) {
    return paletteTemplate(brand, { ...versions, framework: pin });
  }
  return versions ? paletteTemplate(brand, versions) : null;
}

async function lookLinkOf(input: {
  readonly palettes: NonNullable<IPortableApiReady['palettes']>;
  readonly sites: IPortableSitesConfig;
  readonly brand: string;
  readonly override: string;
  readonly request: Request;
  readonly identity: IApiIdentity;
  readonly options?: IApiReachNetworkOptions;
  readonly projectHint?: string;
  readonly isOperator?: () => Promise<boolean>;
}): Promise<string | null> {
  const project = await resolvePaletteOwner(input);
  if (!project) return null;
  const scheme = input.options?.scheme ?? 'https';
  const share = new Request(`${scheme}://${project.subdomain}.${input.sites.projectsDomain}${PREVIEW_SHARE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ previewOverride: input.override, path: '/', hours: LOOK_HOURS }),
  });
  const clientIpHeader = input.options?.clientIpHeader ?? 'cf-connecting-ip';
  const address = input.options?.clientIp ? input.options.clientIp(input.request) : (input.request.headers.get('cf-connecting-ip') ?? undefined);
  if (address) share.headers.set(clientIpHeader, address);
  const res = await input.identity.forward(share, (forwarded) => input.sites.platform ? input.sites.platform.fetch(forwarded) : fetch(forwarded));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const { url } = await res.json() as { url?: unknown };
  return typeof url === 'string' ? url : null;
}

function forgeCacheOf(targets: ReadonlyMap<string, IPublishTarget>): IForgeArtifactCache | undefined {
  const store = targets.get('platform')?.providers.find((p) => p.store === 'private-code');
  if (!store || store.connector.transport !== 's3') return undefined;
  const cacheKey = `${store.connector.endpoint}|${store.connector.bucket}|${store.connector.prefix ?? ''}`;
  let cached = forgeCaches.get(cacheKey);
  if (!cached) {
    const handle = new ConnectorHandle(store);
    cached = createStoreForgeCache({
      get: (key) => handle.get(key),
      put: (key, body, opts) => handle.put(key, body instanceof Uint8Array ? body : new Uint8Array(body), opts),
    }, { prefix: 'forge-cache/' });
    forgeCaches.set(cacheKey, cached);
  }
  return cached;
}

function forwardProjectServerVersionsOf(
  sites: IPortableSitesConfig,
  identity: IApiIdentity,
  options?: IApiReachNetworkOptions,
): NonNullable<IApiHost['forwardProjectServerVersions']> {
  return async ({ project, route, request }) => {
    const scheme = options?.scheme ?? 'https';
    const query = new URLSearchParams({ palette: route.palette });
    if (route.kind === 'restore-version') query.set('version', route.version);
    const targetUrl = `${scheme}://${project.subdomain}.${sites.projectsDomain}${PALETTE_SERVER_VERSIONS_PATH}?${query}`;
    const method = route.kind === 'server-versions' ? 'GET' : route.kind === 'retire-version' ? 'POST' : 'DELETE';
    const body = method === 'POST' ? await request.text() : undefined;
    const inner = new Request(targetUrl, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body } : {}),
    });
    const clientIpHeader = options?.clientIpHeader ?? 'cf-connecting-ip';
    const address = options?.clientIp ? options.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
    if (address) inner.headers.set(clientIpHeader, address);
    return identity.forward(inner, (forwarded) => (sites.platform ? sites.platform.fetch(forwarded) : fetch(forwarded)));
  };
}

/** Assembles the portable IApiHost facade for serveApi(). */
export function createApiHost(
  ...args: [ready: IPortableApiReady, ctx: IHostContext | undefined, identity: IApiIdentity, options?: IApiReachNetworkOptions]
): IApiHost {
  const [ready, ctx, identity, options] = args;
  const forgeCache = forgeCacheOf(ready.targets);
  let operatorCheck: Promise<boolean> | null = null;
  const isOperator = (): Promise<boolean> => {
    operatorCheck ??= (async () => {
      const permission = (ready.operatorPermission ?? '').trim();
      const cabinetId = ready.cabinetProjectId;
      if (!permission || !cabinetId || !ready.projectRegistry) return false;
      const cabinet = await ready.projectRegistry.byId(cabinetId);
      if (!cabinet || cabinet.status !== 'active' || cabinet.ready !== true) return false;
      try {
        const resolved = await identity.caller(cabinet.id);
        return new AccessPolicy(cabinet.id, resolved.current.scopeIds).can(resolved.current, permission, '*');
      } catch (error) {
        if (error instanceof IdentityError && (error.code === 'FORBIDDEN' || error.code === 'INVALID_PASS')) {
          return false;
        }
        throw error;
      }
    })();
    operatorCheck.catch(() => {
      operatorCheck = null;
    });
    return operatorCheck;
  };
  return {
    identity,
    registry: ready.projectRegistry,
    retryPalette: (input) => retryPaletteCatalogue(ready.codeIo(), {
      ...input,
      authorize: async () => {
        const { current } = await identity.caller(input.projectId, { fresh: true });
        if (!new AccessPolicy(input.projectId, current.scopeIds).can(current, 'code.release', '*')) throw new IdentityError('FORBIDDEN');
      },
    }),
    captureTarget: async (target, permission) => {
      await apiCodeIoPort(ready.codeIo(), identity, target, permission === 'code.release' ? 'release.plan' : 'sources.read', '0'.repeat(64));
    },
    cabinetProjectId: ready.cabinetProjectId,
    operatorPermission: ready.operatorPermission,
    targets: ready.targets,
    fullIdOf: (module) => ready.modules.fullIdOf(module),
    run: async (inward, code) => {
      const expectedCode = code ? await ready.modules.fullIdOf('code') : null;
      return ready.runner.fetch(inward, undefined, grantThrough(ctx), undefined, undefined, [], undefined, undefined, async (request, routed) => {
        if (!code || !expectedCode || routed.moduleId !== expectedCode) throw new IdentityError('FORBIDDEN');
        const admission = await codePublishPhase('ADMIT_SOURCE', () => ready.codeIo().sources.bind(routed, 'platform'));
        if (!admission) throw new IdentityError('FORBIDDEN');
        const bytes = await request.clone().arrayBuffer();
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
        const operation = code.action === 'push' ? 'release.push' : code.action === 'plan' ? 'release.plan' : code.action === 'draft' ? 'draft.add' : 'draft.list';
        const { port, caller } = await codePublishPhase('BIND_CODE_IO', () => apiCodeIoPort(ready.codeIo(), identity, code.target, operation, digest, ctx, admission));
        const headers = new Headers(request.headers);
        headers.set(IDENTITY_HEADER, apiCallerJson(caller));
        return { request: ProjectAccess.withContext(new Request(request, { headers }), { projectId: caller.current.projectId, scopeIds: caller.current.scopeIds }), code: port };
      });
    },
    paletteTarget: ready.palettes ? (brand, project) => paletteTargetOf(ready.palettes!, brand, project, isOperator) : null,
    ensurePalette: ready.palettes ? (brand, permission, ensureOpts) => apiEnsurePalette(ready.codeIo(), identity, brand, permission, ensureOpts) : null,
    sourcesOf: async (target, operation) => {
      const { port } = await apiCodeIoPort(ready.codeIo(), identity, target, operation, '0'.repeat(64));
      const session = new CodeIoSession(port);
      return Object.assign(session.private, { finish: () => session.finish(), abandon: () => session.abandon() });
    },
    templateOf: ready.sites ? (brand) => templateFor(ready.sites!, brand) : null,
    build: ready.builder ? async (...buildArgs: Parameters<NonNullable<IApiHost['build']>>) => {
      const [name, build, permission, projectHint] = buildArgs;
      const target = name.startsWith('palettes/') && ready.palettes ? await paletteTargetOf(ready.palettes, name.slice(9), projectHint, isOperator) : ready.targets.get(name);
      if (!target) throw new IdentityError('FORBIDDEN');
      const { port, caller } = await apiCodeIoPort(ready.codeIo(), identity, target, permission === 'code.release' ? 'builder.release' : 'builder.edit', '0'.repeat(64));
      return runBuildRequest(ready.builder!.coordinator(caller.current.projectId, ready.builder!.version), ready.builder!.version, build, port);
    } : null,
    releasedOf: (target) => releasedFor(target, ready.sites),
    lookLink: ready.palettes && ready.sites
      ? (...lookArgs: Parameters<NonNullable<IApiHost['lookLink']>>) => {
        const [brand, override, request, projectHint] = lookArgs;
        return lookLinkOf({ palettes: ready.palettes!, sites: ready.sites!, brand, override, request, identity, options, projectHint, isOperator });
      }
      : null,
    ...(forgeCache ? { forge: { cache: forgeCache } } : {}),
    forwardProjectServerVersions: ready.sites ? forwardProjectServerVersionsOf(ready.sites, identity, options) : null,
  };
}

/** Creates the portable ICodeReach facade bridging MCP code tools to serveApi() and siteReach. */
export function createApiCodeReach(
  ...args: [
    ready: IPortableApiReady,
    sites: IPortableSitesConfig,
    site: IPortableSiteReach,
    ctx: IHostContext | undefined,
    identity: IApiIdentity,
    apiOrigin: string,
    options?: IApiReachNetworkOptions,
  ]
): IPortableCodeReach {
  const [ready, sites, site, ctx, identity, apiOrigin, options] = args;
  const host = createApiHost(ready, ctx, identity, options);
  return {
    projectsDomain: sites.projectsDomain,
    sitesOf: (user) => identity.sites(sites.registry, user),
    api: async (request) => {
      const actual = new Request(new URL(new URL(request.url).pathname + new URL(request.url).search, apiOrigin), request);
      const result = await identity.forward(actual, (forwarded) => serveApi(forwarded, host));
      return assertOkForwardResponse(result);
    },
    site: (request) => site.fetch(request),
    registry: ready.registry,
  };
}
