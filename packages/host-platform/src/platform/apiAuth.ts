import { AccessPolicy, ProjectAccess, PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityRequestCaller } from '@mosetta/identity';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { paletteBrandIssue } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry } from '@mosetta/tenancy';
import { apiCallerJson } from './apiAccess';
import { PALETTES_KEY, paletteTargetName } from './apiConfig';
import type { IApiHost, IPublishTarget, TEnsurePaletteOutcome } from './apiConfig';

export interface ICallerOf {
  readonly user: { readonly id: string; readonly via: string; readonly login: string };
  readonly tokenId: string;
  readonly resolved: IIdentityRequestCaller;
}

export interface IInwardRequestOptions {
  readonly request: Request;
  readonly fullId: string;
  readonly action: string;
  readonly target: IPublishTarget | null;
  readonly caller: ICallerOf;
}

export interface IWithLookOptions {
  readonly answer: Response;
  readonly host: IApiHost;
  readonly brand: string;
  readonly request: Request;
  readonly extra?: Record<string, unknown>;
  readonly project?: string;
}

export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

export const failResponse = (status: number, code: string, message: string): Response => jsonResponse(status, { error: { code, message } });

export async function bodyOf(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    // fallback: malformed or empty JSON request body is treated as absent
    return null;
  }
}

/** The request as the API's action gets it: its own action address and host-issued identity headers. */
export async function inwardRequest(options: IInwardRequestOptions): Promise<Request> {
  const { request, fullId, action, target, caller } = options;
  const headers = new Headers(request.headers);
  headers.delete(PROJECT_ACCESS_HEADER);
  headers.delete('authorization');
  headers.delete('cookie');
  headers.delete(PUBLISH_TARGET_HEADER);
  headers.delete(DRAFT_ACCESS_HEADER);
  for (const word of [SITE_HEADER, SERVICE_CALL_HEADER, BLOCK_GIVEN_HEADER]) headers.delete(word);
  headers.set(IDENTITY_HEADER, apiCallerJson(caller.resolved));
  if (target) {
    headers.set(PUBLISH_TARGET_HEADER, JSON.stringify({
      name: target.name,
      requireClean: target.requireClean,
      tokenId: caller.tokenId,
      ...(target.palette ? { palette: target.palette } : {}),
    }));
  }
  const url = new URL(`/api/server-action/${fullId}/${action}`, request.url);
  return ProjectAccess.withContext(new Request(url, { method: request.method, headers, body: await request.arrayBuffer() }), {
    projectId: caller.resolved.current.projectId,
    scopeIds: caller.resolved.current.scopeIds,
  });
}

const isReadyProject = (project: IProjectRecord | null): project is IProjectRecord => project !== null && project.status === 'active' && project.ready === true;

async function resolveExistingPaletteOwner(registry: IProjectRegistry, brand: string, projectHint?: string): Promise<IProjectRecord | null> {
  const palette = await registry.palette(brand);
  if (!palette || palette.brand !== brand) return null;
  const named = await registry.byNamespace(brand);
  if (named && named.id !== palette.projectId) return null;
  const owner = await registry.byId(palette.projectId);
  if (!isReadyProject(owner)) return null;
  if (projectHint && owner.namespace !== projectHint && owner.subdomain !== projectHint) return null;
  return owner;
}

async function resolveHintedPaletteOwner(registry: IProjectRegistry, brand: string, projectHint: string): Promise<IProjectRecord | null> {
  if (paletteBrandIssue(brand)) return null;
  const claimedNs = await registry.byNamespace(brand);
  if (claimedNs && claimedNs.namespace !== projectHint && claimedNs.subdomain !== projectHint) return null;
  const hinted = (await registry.byNamespace(projectHint)) ?? (await registry.bySubdomain(projectHint));
  if (!isReadyProject(hinted)) return null;
  const actual = await registry.byId(hinted.id);
  return isReadyProject(actual) ? actual : null;
}

async function resolveNamespacePaletteOwner(registry: IProjectRegistry, brand: string): Promise<IProjectRecord | null> {
  const named = await registry.byNamespace(brand);
  if (!isReadyProject(named) || named.namespace !== brand) return null;
  const actual = await registry.byId(named.id);
  return isReadyProject(actual) && actual.namespace === brand ? actual : null;
}

/** Resolves the active project owning `brand` (or authorized to claim a new multi-brand palette). */
export async function apiPaletteProject(registry: IProjectRegistry, brand: string, projectHint?: string): Promise<IProjectRecord | null> {
  const existing = await registry.palette(brand);
  if (existing) return resolveExistingPaletteOwner(registry, brand, projectHint);
  if (projectHint && projectHint !== brand) return resolveHintedPaletteOwner(registry, brand, projectHint);
  return resolveNamespacePaletteOwner(registry, brand);
}

export async function operatorProject(host: IApiHost): Promise<IProjectRecord> {
  const project = host.registry && host.cabinetProjectId ? await host.registry.byId(host.cabinetProjectId) : null;
  if (!isReadyProject(project)) throw new IdentityError('FORBIDDEN');
  return project;
}

export async function checkedCaller(host: IApiHost, project: IProjectRecord, operations: readonly string[]): Promise<ICallerOf> {
  const resolved = await host.identity.caller(project.id);
  const policy = new AccessPolicy(project.id, resolved.current.scopeIds);
  if (!operations.every((operation) => policy.can(resolved.current, operation, '*'))) throw new IdentityError('FORBIDDEN');
  return { user: resolved.person, tokenId: resolved.proof.tokenId, resolved };
}

export function operatorPermissionOf(host: IApiHost): string {
  const permission = (host.operatorPermission ?? '').trim();
  if (!permission) throw new IdentityError('FORBIDDEN');
  return permission;
}

export async function intoTarget(host: IApiHost, target: IPublishTarget, operation: 'code.edit' | 'code.release'): Promise<ICallerOf> {
  if (!target.palette) return checkedCaller(host, await operatorProject(host), [operatorPermissionOf(host), operation]);
  if (target.name !== paletteTargetName(target.palette) || !host.registry) throw new IdentityError('FORBIDDEN');
  const project = await apiPaletteProject(host.registry, target.palette, target.project);
  if (!project) throw new IdentityError('FORBIDDEN');
  return checkedCaller(host, project, [operation]);
}

/** The target an address names — a palette's asked of the registry — or null. */
export async function targetNamed(host: IApiHost, name: string, project?: string): Promise<IPublishTarget | null> {
  const target = !name.startsWith(`${PALETTES_KEY}/`) ? host.targets.get(name) ?? null
    : host.paletteTarget ? await host.paletteTarget(name.slice(PALETTES_KEY.length + 1), project) : null;
  return target?.name === name ? target : null;
}

export async function missingTargetFailure(host: IApiHost, targetName: string, requestedProject: string | undefined): Promise<Response> {
  if (!targetName.startsWith(`${PALETTES_KEY}/`) || !host.registry) {
    return failResponse(404, 'NO_SUCH_TARGET', `nothing is published as "${targetName}" here`);
  }
  const brand = targetName.slice(PALETTES_KEY.length + 1);
  const existing = await host.registry.palette(brand);
  if (existing) return failResponse(409, 'BRAND_TAKEN', `brand "${brand}" already belongs to another project`);
  if (requestedProject && requestedProject !== brand) {
    const issue = paletteBrandIssue(brand);
    if (issue) return failResponse(400, 'INVALID_BRAND', `brand "${brand}": ${issue}`);
    const claimedNs = await host.registry.byNamespace(brand);
    if (claimedNs && claimedNs.namespace !== requestedProject && claimedNs.subdomain !== requestedProject) {
      return failResponse(409, 'BRAND_TAKEN', `brand "${brand}" is already reserved by another project`);
    }
  }
  return failResponse(404, 'NO_SUCH_TARGET', `nothing is published as "${targetName}" here`);
}

export function normalizeEnsureOutcome(
  outcome: TEnsurePaletteOutcome | undefined,
  brand: string,
): { readonly ok: true; readonly paletteId?: string; readonly synced?: boolean } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (outcome === undefined || outcome === true) return { ok: true };
  if (outcome === false) return { ok: false, code: 'NO_SUCH_PALETTE', message: `the palette ${brand} could not be made` };
  return outcome;
}

/** A draft's answer with the link to look at the site with every block of it. */
export async function withLook(options: IWithLookOptions): Promise<Response> {
  const { answer, host, brand, request, extra = {}, project } = options;
  const body = await answer.json().catch(() => null) as { draft?: { id?: unknown } } & Record<string, unknown> | null;
  const draftId = body?.draft?.id;
  const look = typeof draftId === 'string' && draftId && host.lookLink
    ? await host.lookLink(brand, `${brand}:${draftId}`, request, project).catch(() => null)
    : null;
  return jsonResponse(answer.status, { ...(body ?? {}), ...extra, ...(look ? { look } : {}) });
}
