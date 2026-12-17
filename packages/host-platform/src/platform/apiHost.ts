import { isValidPackageName } from '@mosetta/core/naming';
import { writeTar } from '@mosetta/tar';
import { PALETTE_ID_RE } from '@mosetta/tenancy';
import {
  createDefaultForgeCache,
  parseFrameworkBundleRoute,
  parseNpmTarballRoute,
  serveForgeFrameworkBundle,
  serveForgeNpmTarball,
} from '../palettes/forgeProxy';
import type { IForgeProxyOptions } from '../palettes/forgeProxy';
import { ProjectPermissionsUnavailable } from '../permissions/projectPermissions';
import { apiIdentityFailure } from './apiAccess';
import {
  apiPaletteProject,
  checkedCaller,
  failResponse,
  intoTarget,
  inwardRequest,
  jsonResponse,
  missingTargetFailure,
  normalizeEnsureOutcome,
  operatorPermissionOf,
  operatorProject,
  targetNamed,
  withLook,
} from './apiAuth';
import {
  ApiConfigError,
  ApiModules,
  PALETTE_ID_HEADER,
  PALETTES_KEY,
  PROJECT_HEADER,
  codePublishPhase,
  paletteTarget,
  paletteTargetName,
  parsePaletteTemplate,
  parsePublishTargets,
} from './apiConfig';
import type { IApiHost, IPublishTarget, TEnsurePaletteOutcome } from './apiConfig';
import { handleSourcesRoute } from './apiSources';
import { serveApiProjectPaletteRoute } from './apiProjectPalettes';

export {
  ApiConfigError, ApiModules, PALETTE_ID_HEADER, PALETTES_KEY, PROJECT_HEADER,
  apiPaletteProject, codePublishPhase, paletteTarget, paletteTargetName, parsePaletteTemplate, parsePublishTargets,
};
export type { IApiHost, IPublishTarget, TEnsurePaletteOutcome };

const CODE_PATH_RE = /^\/v1\/code\/([a-z][a-z0-9-]{0,31})\/([A-Za-z][A-Za-z0-9]{0,63})$/;
const BUILD_PATH_RE = /^\/v1\/builds\/([a-z][a-z0-9-]{0,31})$/;
const MODULE_PATH_RE = /^\/v1\/([a-z][a-z0-9-]{0,31})\/([A-Za-z][A-Za-z0-9]{0,63})$/;
const PALETTE_SOURCES_RE = /^\/v1\/palettes\/(.+)\/(sources|check|release|draft|lock|released)$/;
const PALETTE_CODE_RE = /^\/v1\/code\/palettes\/(.+)\/([A-Za-z][A-Za-z0-9]{0,63})$/;
const PALETTE_BUILDS_RE = /^\/v1\/builds\/palettes\/(.+)$/;
const sharedForgeCache = createDefaultForgeCache();
function decodePaletteBrand(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidPackageName(decoded) ? decoded : null;
  } catch {
    // fallback: malformed percent-encoding fails brand validation
    return null;
  }
}
interface ICodeRouteOptions {
  readonly request: Request;
  readonly host: IApiHost;
  readonly targetName: string;
  readonly action: string;
  readonly requestedProject?: string;
  readonly requestedPaletteId?: string;
}
interface IEnsuredPaletteMeta {
  readonly paletteId?: string;
  readonly synced?: boolean;
}
type TMatchedApiRoute
  = | { readonly kind: 'sources'; readonly brand: string; readonly what: string }
  | { readonly kind: 'code'; readonly targetName: string; readonly action: string }
  | { readonly kind: 'builds'; readonly targetName: string }
  | { readonly kind: 'module'; readonly module: string; readonly action: string };
async function checkPaletteIdConflict(host: IApiHost, target: IPublishTarget, requestedPaletteId?: string): Promise<Response | null> {
  if (!target.palette || !requestedPaletteId || !host.registry) return null;
  const byId = await host.registry.paletteById(requestedPaletteId);
  if (!byId || byId.brand === target.palette) return null;
  return failResponse(409, 'PALETTE_ID_CONFLICT', `palette id "${requestedPaletteId}" already belongs to palette "${byId.brand}" — generate a new palette id`);
}

async function resolveCodePaletteMeta(
  host: IApiHost,
  target: IPublishTarget,
  options: { readonly action: string; readonly permission: 'code.edit' | 'code.release'; readonly requestedProject?: string; readonly requestedPaletteId?: string },
): Promise<{ readonly ok: true; readonly meta: IEnsuredPaletteMeta } | { readonly ok: false; readonly response: Response }> {
  if (!target.palette) return { ok: true, meta: {} };
  if (options.action === 'push' || options.action === 'draft') {
    const ensured = normalizeEnsureOutcome(
      await codePublishPhase('ENSURE_PALETTE', async () => host.ensurePalette?.(target.palette!, options.permission, {
        project: target.project ?? options.requestedProject,
        paletteId: options.requestedPaletteId,
        ...(options.action === 'draft' ? { draft: true } : {}),
      })),
      target.palette,
    );
    if (!ensured.ok) return { ok: false, response: failResponse(409, ensured.code, ensured.message) };
    return {
      ok: true,
      meta: { ...(ensured.paletteId ? { paletteId: ensured.paletteId } : {}), ...(ensured.synced ? { synced: true } : {}) },
    };
  }
  const existing = host.registry ? await host.registry.palette(target.palette) : null;
  if (!existing) return { ok: true, meta: {} };
  return {
    ok: true,
    meta: { paletteId: existing.id, ...(options.requestedPaletteId && existing.id !== options.requestedPaletteId ? { synced: true } : {}) },
  };
}

async function decorateCodeResponse(
  answered: Response,
  options: ICodeRouteOptions & { readonly target: IPublishTarget; readonly meta: IEnsuredPaletteMeta },
): Promise<Response> {
  const paletteExtra: Record<string, unknown> = {
    ...(options.meta.paletteId ? { paletteId: options.meta.paletteId } : {}),
    ...(options.meta.synced ? { paletteIdSynced: true } : {}),
  };
  if (options.action === 'draft' && options.target.palette && answered.ok) {
    return withLook({
      answer: answered,
      host: options.host,
      brand: options.target.palette,
      request: options.request,
      extra: paletteExtra,
      project: options.target.project ?? options.requestedProject,
    });
  }
  if (answered.ok && Object.keys(paletteExtra).length) {
    const body = await answered.json().catch(() => null) as Record<string, unknown> | null;
    if (body && typeof body === 'object') return jsonResponse(answered.status, { ...body, ...paletteExtra });
  }
  return answered;
}

async function handleCodeRoute(options: ICodeRouteOptions): Promise<Response> {
  const { request, host, targetName, action, requestedProject, requestedPaletteId } = options;
  const target = await codePublishPhase('RESOLVE_TARGET', () => targetNamed(host, targetName, requestedProject));
  if (!target) return missingTargetFailure(host, targetName, requestedProject);
  if (!['plan', 'push', 'draft', 'drafts'].includes(action)) return failResponse(404, 'NO_SUCH_ACTION', 'no such code action');
  const permission = action === 'push' || action === 'plan' ? 'code.release' : 'code.edit';
  const caller = await codePublishPhase('AUTHORIZE_TARGET', () => intoTarget(host, target, permission));
  const conflict = await checkPaletteIdConflict(host, target, requestedPaletteId);
  if (conflict) return conflict;
  if (target.palette && host.retryPalette && (action === 'plan' || action === 'push')) {
    const retried = await host.retryPalette({ target, request, action, projectId: caller.resolved.current.projectId });
    if (retried) return retried;
  }
  await codePublishPhase('CAPTURE_TARGET', () => host.captureTarget(target, permission));
  const fullId = await host.fullIdOf('code');
  if (!fullId) return failResponse(503, 'API_NOT_DEPLOYED', 'the API\'s code is not deployed here yet');
  const paletteResult = await resolveCodePaletteMeta(host, target, { action, permission, requestedProject, requestedPaletteId });
  if (!paletteResult.ok) return paletteResult.response;
  const answered = await host.run(
    await inwardRequest({ request, fullId, action, target, caller }),
    { target, action: action as 'plan' | 'push' | 'draft' | 'drafts' },
  );
  return decorateCodeResponse(answered, { ...options, target, meta: paletteResult.meta });
}

async function handleBuildsRoute(request: Request, host: IApiHost, options: { readonly targetName: string; readonly requestedProject?: string }): Promise<Response> {
  const target = await targetNamed(host, options.targetName, options.requestedProject);
  if (!target) return failResponse(404, 'NO_SUCH_TARGET', `nothing is published as "${options.targetName}" here`);
  await intoTarget(host, target, 'code.edit');
  await host.captureTarget(target, 'code.edit');
  if (!host.build) return failResponse(501, 'NO_BUILDER', 'this API builds nothing');
  const released = host.releasedOf ? await host.releasedOf(target) : [];
  const body = writeTar([
    { name: 'archive.tar', data: new Uint8Array(await request.arrayBuffer()) },
    { name: 'released.json', data: new TextEncoder().encode(JSON.stringify(released)) },
  ]);
  return host.build(target.name, new Request('http://builder/build', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body,
  }), 'code.edit', target.project ?? options.requestedProject);
}

async function handleModuleRoute(request: Request, host: IApiHost, options: { readonly module: string; readonly action: string }): Promise<Response> {
  const caller = await checkedCaller(host, await operatorProject(host), [operatorPermissionOf(host)]);
  const fullId = await host.fullIdOf(options.module);
  if (!fullId) return failResponse(404, 'NO_SUCH_MODULE', `the API has no "${options.module}" here`);
  return host.run(await inwardRequest({ request, fullId, action: options.action, target: null, caller }));
}

async function serveForgeProxy(request: Request, host: IApiHost, pathname: string): Promise<Response | null> {
  const forgeNpm = parseNpmTarballRoute(pathname);
  const forgeFramework = forgeNpm ? null : parseFrameworkBundleRoute(pathname);
  if (!forgeNpm && !forgeFramework) return null;
  if (request.method !== 'GET') return failResponse(405, 'METHOD', 'GET only');
  await host.identity.person();
  const forgeOpts: IForgeProxyOptions = { cache: sharedForgeCache, ...host.forge };
  return forgeNpm ? serveForgeNpmTarball(pathname, forgeOpts) : serveForgeFrameworkBundle(pathname, forgeOpts);
}

function matchApiRoute(pathname: string): TMatchedApiRoute | null {
  const src = PALETTE_SOURCES_RE.exec(pathname);
  if (src) {
    const brand = decodePaletteBrand(src[1]);
    return brand ? { kind: 'sources', brand, what: src[2] } : null;
  }
  const pCode = PALETTE_CODE_RE.exec(pathname);
  if (pCode) {
    const brand = decodePaletteBrand(pCode[1]);
    return brand ? { kind: 'code', targetName: `palettes/${brand}`, action: pCode[2] } : null;
  }
  const pBuild = PALETTE_BUILDS_RE.exec(pathname);
  if (pBuild) {
    const brand = decodePaletteBrand(pBuild[1]);
    return brand ? { kind: 'builds', targetName: `palettes/${brand}` } : null;
  }
  const code = CODE_PATH_RE.exec(pathname);
  if (code) return { kind: 'code', targetName: code[1], action: code[2] };
  const builds = BUILD_PATH_RE.exec(pathname);
  if (builds) return { kind: 'builds', targetName: builds[1] };
  const other = MODULE_PATH_RE.exec(pathname);
  return other && !['builds', 'code', 'palettes'].includes(other[1]) ? { kind: 'module', module: other[1], action: other[2] } : null;
}

function methodErrorFor(route: TMatchedApiRoute, method: string): Response | null {
  const isSourcesGet = route.kind === 'sources' && (route.what === 'sources' || route.what === 'released') && method === 'GET';
  if (method === 'POST' || isSourcesGet) return null;
  if (route.kind === 'sources' && route.what === 'sources') return failResponse(405, 'METHOD', 'GET or POST');
  if (route.kind === 'sources' && route.what === 'released') return failResponse(405, 'METHOD', 'GET only');
  return failResponse(405, 'METHOD', 'POST only');
}

function dispatchApiRoute(
  route: TMatchedApiRoute,
  options: { readonly request: Request; readonly host: IApiHost; readonly requestedProject?: string; readonly requestedPaletteId?: string },
): Promise<Response> {
  switch (route.kind) {
    case 'sources':
      return handleSourcesRoute({ request: options.request, host: options.host, brand: route.brand, what: route.what, requestedProject: options.requestedProject, sharedForgeCache });
    case 'code':
      return handleCodeRoute({ request: options.request, host: options.host, targetName: route.targetName, action: route.action, requestedProject: options.requestedProject, requestedPaletteId: options.requestedPaletteId });
    case 'builds':
      return handleBuildsRoute(options.request, options.host, { targetName: route.targetName, requestedProject: options.requestedProject });
    case 'module':
      return handleModuleRoute(options.request, options.host, { module: route.module, action: route.action });
  }
}

async function serveAvailableApi(request: Request, host: IApiHost): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'GET') {
    return jsonResponse(200, {
      service: 'mosetta API',
      publish: 'POST /v1/code/<target>/<plan|push> with Authorization: Bearer <access pass>',
      mcp: 'POST /mcp (Model Context Protocol, Streamable HTTP) with Authorization: Bearer <access pass>',
    });
  }
  const forgeResponse = await serveForgeProxy(request, host, url.pathname);
  if (forgeResponse) return forgeResponse;
  const projectPaletteResponse = await serveApiProjectPaletteRoute(request, host, url.pathname);
  if (projectPaletteResponse) return projectPaletteResponse;

  const route = matchApiRoute(url.pathname);
  if (!route) return failResponse(404, 'NOT_HERE', 'no such address on the API');
  const methodFailure = methodErrorFor(route, request.method);
  if (methodFailure) return methodFailure;

  if (route.kind === 'code') await codePublishPhase('VERIFY_PERSON', () => host.identity.person());
  else await host.identity.person();

  const requestedProject = (request.headers.get(PROJECT_HEADER) ?? '').trim() || undefined;
  const requestedPaletteId = (request.headers.get(PALETTE_ID_HEADER) ?? '').trim() || undefined;
  if (requestedPaletteId && !PALETTE_ID_RE.test(requestedPaletteId)) {
    return failResponse(400, 'INVALID_PALETTE_ID', `invalid palette id "${requestedPaletteId}"`);
  }
  return dispatchApiRoute(route, { request, host, requestedProject, requestedPaletteId });
}

export async function serveApi(request: Request, host: IApiHost, _now = new Date()): Promise<Response> {
  try {
    const response = await serveAvailableApi(request, host);
    const headers = new Headers(response.headers);
    if (!headers.get('cache-control')?.includes('immutable')) headers.set('cache-control', 'private, no-store');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch (error) {
    const identityFailure = apiIdentityFailure(error, request);
    if (identityFailure) return identityFailure;
    if (error instanceof ProjectPermissionsUnavailable) return error.response();
    throw error;
  }
}
