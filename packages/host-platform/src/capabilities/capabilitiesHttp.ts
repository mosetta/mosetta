// Unified Capabilities HTTP API router (`/__mosetta__/capabilities/*`) with `token.scope ∩ RBAC(person)` enforcement.
import { handleCapabilitiesDatabase } from './capabilitiesDatabaseHttp';
import {
  CAPABILITIES_API_PREFIX,
  capabilityDeniedResponse,
  normalizeReadOnlyVia,
  readOnlyDelegationPermissions,
  resolveDownscopedReadOnlyCapabilities,
} from './capabilitiesModel';
import type { ICapabilitiesActor, ICapabilitiesPort } from './capabilitiesPort';

export { createCapabilitiesPort } from './capabilitiesPort';
export type {
  ICapabilitiesActor,
  ICapabilitiesDeclaredSecret,
  ICapabilitiesPaletteEntry,
  ICapabilitiesPort,
  ICapabilitiesServedService,
  ICapabilitiesSiteSnapshot,
} from './capabilitiesPort';

interface IRouteContext {
  readonly port: ICapabilitiesPort;
  readonly actor: ICapabilitiesActor;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

function fail(status: number, code: string, message: string): Response {
  return json(status, { error: { code, message } });
}

async function handleDownscope(request: Request, _subpath: string, ctx: IRouteContext): Promise<Response> {
  if (request.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', 'POST required');
  if (!ctx.port.delegate) return fail(501, 'DELEGATION_UNAVAILABLE', 'Token downscoping is unavailable on this host');
  const rawBody: unknown = await request.json().catch(() => ({}));
  const viaInput = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? (rawBody as { readonly via?: unknown }).via
    : undefined;
  const via = normalizeReadOnlyVia(viaInput);
  const delegated = await ctx.port.delegate({
    via,
    projects: [{ projectId: ctx.port.projectId, permissions: [...readOnlyDelegationPermissions()] }],
  });
  const grantedReadOnly = resolveDownscopedReadOnlyCapabilities(ctx.port.projectId, ctx.actor.capabilities);
  return json(200, {
    accessToken: delegated.accessToken,
    expiresAt: delegated.expiresAt,
    readOnly: true,
    capabilities: grantedReadOnly,
  });
}

async function handleCodeRoute(request: Request, subpath: string, ctx: IRouteContext): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (!ctx.actor.capabilities.has('code.manage') || ctx.actor.readOnly) return capabilityDeniedResponse('code.manage');
    return fail(405, 'METHOD_NOT_ALLOWED', 'GET or HEAD required for code artifact reads');
  }
  if (!ctx.actor.capabilities.has('code.read')) return capabilityDeniedResponse('code.read');
  const slash = subpath.indexOf('/');
  if (slash <= 0 || slash >= subpath.length - 1) return fail(400, 'BAD_REQUEST', 'Expected /code/<source>/<key>');
  const reply = await ctx.port.readCode(subpath.slice(0, slash), subpath.slice(slash + 1));
  if (!reply) return fail(404, 'NOT_FOUND', 'Code artifact not found');
  if (request.method === 'HEAD') {
    await reply.body?.cancel();
    return new Response(null, { status: reply.status, headers: reply.headers });
  }
  return reply;
}

async function handleContentRoute(request: Request, subpath: string, ctx: IRouteContext): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (!ctx.actor.capabilities.has('content.read')) return capabilityDeniedResponse('content.read');
    const reply = await ctx.port.readContent(subpath);
    if (!reply) return fail(404, 'NOT_FOUND', 'Content object not found');
    if (request.method === 'HEAD') {
      await reply.body?.cancel();
      return new Response(null, { status: reply.status, headers: reply.headers });
    }
    return reply;
  }
  if (ctx.actor.readOnly || !ctx.actor.capabilities.has('content.write')) {
    return capabilityDeniedResponse('content.write', {
      code: ctx.actor.readOnly ? 'READ_ONLY_MODE' : 'CAPABILITY_DENIED',
      message: 'Content writes require content.write. Pass --remote-write for staging or use local overlay.',
    });
  }
  return ctx.port.writeContent ? ctx.port.writeContent(request, subpath) : fail(501, 'CONTENT_WRITE_UNAVAILABLE', 'Content write handler unavailable');
}

async function handleMediaRoute(request: Request, subpath: string, ctx: IRouteContext): Promise<Response> {
  const isRead = request.method === 'GET' || request.method === 'HEAD';
  if (isRead && !ctx.actor.capabilities.has('media.read')) return capabilityDeniedResponse('media.read');
  if (!isRead && (ctx.actor.readOnly || !ctx.actor.capabilities.has('media.write'))) {
    return capabilityDeniedResponse('media.write', {
      code: ctx.actor.readOnly ? 'READ_ONLY_MODE' : 'CAPABILITY_DENIED',
      message: 'Media writes require media.write. Pass --remote-write for staging.',
    });
  }
  return ctx.port.handleMedia ? ctx.port.handleMedia(request, subpath) : fail(501, 'MEDIA_UNAVAILABLE', 'Media capability unavailable');
}

function handleActionsRoute(request: Request, subpath: string, ctx: IRouteContext): Promise<Response> {
  if (!ctx.actor.capabilities.has('actions.invoke')) return Promise.resolve(capabilityDeniedResponse('actions.invoke'));
  return ctx.port.handleAction
    ? ctx.port.handleAction(request, subpath, { readOnly: ctx.actor.readOnly })
    : Promise.resolve(fail(501, 'ACTIONS_UNAVAILABLE', 'Action invocation capability unavailable'));
}

function handlePreviewsRoute(request: Request, subpath: string, ctx: IRouteContext): Promise<Response> {
  if (subpath !== 'share') return Promise.resolve(fail(404, 'NOT_FOUND', 'Unknown previews capability path'));
  if (ctx.actor.readOnly || !ctx.actor.capabilities.has('previews.share')) return Promise.resolve(capabilityDeniedResponse('previews.share'));
  return ctx.port.sharePreview ? ctx.port.sharePreview(request) : Promise.resolve(fail(501, 'PREVIEWS_UNAVAILABLE', 'Preview sharing unavailable'));
}

function handleRepositoriesRoute(request: Request, _subpath: string, ctx: IRouteContext): Promise<Response> {
  if (!ctx.actor.capabilities.has('repositories.read')) return Promise.resolve(capabilityDeniedResponse('repositories.read'));
  return ctx.port.handleRepositories ? ctx.port.handleRepositories(request) : Promise.resolve(fail(501, 'REPOSITORIES_UNAVAILABLE', 'Repositories unavailable'));
}

type TResourceHandler = (request: Request, subpath: string, ctx: IRouteContext) => Promise<Response>;

const RESOURCE_HANDLERS: Readonly<Record<string, TResourceHandler>> = {
  downscope: handleDownscope,
  content: handleContentRoute,
  media: handleMediaRoute,
  code: handleCodeRoute,
  database: (request, subpath, ctx) => handleCapabilitiesDatabase(request, subpath, { port: ctx.port.database, actor: ctx.actor }),
  actions: handleActionsRoute,
  previews: handlePreviewsRoute,
  repositories: handleRepositoriesRoute,
};

/** Unified HTTP dispatcher for `/__mosetta__/capabilities` and `/__mosetta__/capabilities/<resource>/*`. */
export async function handleCapabilitiesHttp(
  request: Request,
  port: ICapabilitiesPort | null | undefined,
  actor: ICapabilitiesActor,
): Promise<Response> {
  if (!port) return fail(501, 'CAPABILITIES_UNAVAILABLE', 'Capabilities HTTP API is unavailable on this host');
  const { pathname } = new URL(request.url);
  if (pathname === CAPABILITIES_API_PREFIX || pathname === `${CAPABILITIES_API_PREFIX}/`) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'METHOD_NOT_ALLOWED', 'GET or HEAD required');
    const snap = await port.snapshot(actor);
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(snap), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
    });
  }
  if (!pathname.startsWith(`${CAPABILITIES_API_PREFIX}/`)) return fail(404, 'NOT_FOUND', 'Unknown capabilities path');
  const rest = pathname.slice(CAPABILITIES_API_PREFIX.length + 1);
  const slash = rest.indexOf('/');
  const resource = slash === -1 ? rest : rest.slice(0, slash);
  const subpath = slash === -1 ? '' : rest.slice(slash + 1);
  const handler = Object.hasOwn(RESOURCE_HANDLERS, resource) ? RESOURCE_HANDLERS[resource] : undefined;
  return handler ? handler(request, subpath, { port, actor }) : fail(404, 'NOT_FOUND', `Unknown capability resource "${resource}"`);
}
