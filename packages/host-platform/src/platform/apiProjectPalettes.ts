import { isValidPackageName } from '@mosetta/core/naming';
import { AccessPolicy } from '@mosetta/server-action/access';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { IApiHost } from './apiConfig';
import { failResponse } from './apiAuth';
import { restorePaletteVersion, retirePaletteVersion } from './paletteServerVersionsHttp';
import type { IPaletteServerVersionsHere } from './paletteServerVersionsHttp';

const SERVER_VERSIONS_RE = /^\/v1\/projects\/([A-Za-z0-9_-]{1,128})\/palettes\/(.+)\/server-versions$/;
const RETIRE_VERSION_RE = /^\/v1\/projects\/([A-Za-z0-9_-]{1,128})\/palettes\/(.+)\/retired-versions$/;
const RESTORE_VERSION_RE = /^\/v1\/projects\/([A-Za-z0-9_-]{1,128})\/palettes\/(.+)\/retired-versions\/([^/]+)$/;

export type TMatchedProjectPaletteRoute
  = | { readonly kind: 'server-versions'; readonly projectId: string; readonly palette: string }
    | { readonly kind: 'retire-version'; readonly projectId: string; readonly palette: string }
    | { readonly kind: 'restore-version'; readonly projectId: string; readonly palette: string; readonly version: string };

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    // fallback: malformed percent-encoding fails route validation
    return null;
  }
}

/** Matches `/v1/projects/:id/palettes/:pkg/{server-versions,retired-versions[/:version]}`. */
export function matchProjectPaletteRoute(pathname: string): TMatchedProjectPaletteRoute | null {
  const restore = RESTORE_VERSION_RE.exec(pathname);
  if (restore) {
    const palette = decodeSegment(restore[2]);
    const version = decodeSegment(restore[3]);
    return palette && isValidPackageName(palette) && version
      ? { kind: 'restore-version', projectId: restore[1], palette, version }
      : null;
  }
  const retire = RETIRE_VERSION_RE.exec(pathname);
  if (retire) {
    const palette = decodeSegment(retire[2]);
    return palette && isValidPackageName(palette)
      ? { kind: 'retire-version', projectId: retire[1], palette }
      : null;
  }
  const list = SERVER_VERSIONS_RE.exec(pathname);
  if (list) {
    const palette = decodeSegment(list[2]);
    return palette && isValidPackageName(palette)
      ? { kind: 'server-versions', projectId: list[1], palette }
      : null;
  }
  return null;
}

/** Validates HTTP method for matched project palette server-version routes. */
export function projectPaletteMethodError(route: TMatchedProjectPaletteRoute, method: string): Response | null {
  if (route.kind === 'server-versions' && method !== 'GET') return failResponse(405, 'METHOD', 'GET only');
  if (route.kind === 'retire-version' && method !== 'POST') return failResponse(405, 'METHOD', 'POST only');
  if (route.kind === 'restore-version' && method !== 'DELETE') return failResponse(405, 'METHOD', 'DELETE only');
  return null;
}

export type TApiProjectServerVersionsPort = (project: IProjectRecord) => IPaletteServerVersionsHere;

const FORBIDDEN_PROJECT_MESSAGE = 'The requested access is not allowed';

async function authorizeProjectPaletteRoute(
  host: IApiHost,
  route: TMatchedProjectPaletteRoute,
): Promise<{ readonly ok: true; readonly project: IProjectRecord; readonly mayManage: boolean } | { readonly ok: false; readonly response: Response }> {
  const project = await host.registry!.byId(route.projectId);
  if (!project || project.status !== 'active' || project.ready !== true) {
    return { ok: false, response: failResponse(403, 'FORBIDDEN', FORBIDDEN_PROJECT_MESSAGE) };
  }
  const resolved = await host.identity.caller(project.id, { fresh: route.kind !== 'server-versions' });
  const mayManage = new AccessPolicy(project.id, resolved.current.scopeIds).can(resolved.current, 'palettes.manage', '*');
  const hasProjectAccess = resolved.current.may.some((grant) => grant.projectId === project.id);
  if (!hasProjectAccess || (route.kind !== 'server-versions' && !mayManage)) {
    return { ok: false, response: failResponse(403, 'FORBIDDEN', FORBIDDEN_PROJECT_MESSAGE) };
  }
  return { ok: true, project, mayManage };
}

/** Handles `/v1/projects/:id/palettes/:pkg/...` server-versions inspection and Retire/Restore mutations. */
export async function handleApiProjectPaletteRoute(options: {
  readonly request: Request;
  readonly host: IApiHost;
  readonly route: TMatchedProjectPaletteRoute;
}): Promise<Response> {
  const { request, host, route } = options;
  if (!host.registry || (!host.projectServerVersions && !host.forwardProjectServerVersions)) {
    return failResponse(501, 'SERVER_VERSIONS_UNAVAILABLE', 'Server version lifecycle API is unavailable here');
  }
  const auth = await authorizeProjectPaletteRoute(host, route);
  if (!auth.ok) return auth.response;
  const { project, mayManage } = auth;
  if (host.forwardProjectServerVersions) {
    return host.forwardProjectServerVersions({ project, route, request });
  }
  const here = host.projectServerVersions!(project);
  const summary = await here.read({ palette: route.palette });
  if (!summary) return failResponse(404, 'PALETTE_NOT_FOUND', `palette "${route.palette}" is unavailable on this project`);
  if (route.kind === 'server-versions') {
    return Response.json({ owner: mayManage, ...summary }, { status: 200, headers: { 'cache-control': 'no-store' } });
  }
  if (route.kind === 'retire-version') {
    const body = await request.json().catch(() => null) as { version?: unknown } | null;
    const version = typeof body?.version === 'string' ? body.version.trim() : '';
    return retirePaletteVersion({ here, summary, version });
  }
  return restorePaletteVersion({ here, summary, version: route.version });
}

/** Matches, authenticates, and dispatches `/v1/projects/:id/palettes/:pkg/{server-versions,retired-versions}` routes. */
export async function serveApiProjectPaletteRoute(request: Request, host: IApiHost, pathname: string): Promise<Response | null> {
  const route = matchProjectPaletteRoute(pathname);
  if (!route) return null;
  const methodError = projectPaletteMethodError(route, request.method);
  if (methodError) return methodError;
  await host.identity.person();
  return handleApiProjectPaletteRoute({ request, host, route });
}
