import { AuthHttpClient, IdentityBrowserHttp } from '@mosetta/auth-service';
import { INTERNAL_SECRET_HEADER } from '@mosetta/host-platform/internal';
import { acceptBeacon } from '@mosetta/telemetry-core/beacon';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { createNativeInvokeFetcher, decodeBase64Bytes } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';

export interface ISiteHostConfig {
  readonly authOrigin: string;
  readonly platformOrigin: string;
  readonly cdnOrigin: string;
  readonly internalSecret: string;
  readonly telemetrySecret: string;
}

export interface ISiteRequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly env: INativeWorkerEnv;
  readonly cfg: ISiteHostConfig;
  readonly project: { readonly id: string; readonly subdomain: string };
  readonly traceId: string;
}

const EXTENSION_POINT_RE = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

export function invokePlatform(
  ctx: Pick<ISiteRequestContext, 'env' | 'cfg'>,
  pathAndQuery: string,
  init: RequestInit = {},
): Promise<Response> {
  const fetcher = createNativeInvokeFetcher(ctx.env.INVOKE, 'sys:platform');
  const headers = new Headers(init.headers);
  headers.set(INTERNAL_SECRET_HEADER, ctx.cfg.internalSecret);
  return fetcher.fetch(new Request(`${ctx.cfg.platformOrigin}${pathAndQuery}`, { ...init, headers }));
}

export function createSiteAuthClient(env: INativeWorkerEnv, cfg: ISiteHostConfig): AuthHttpClient {
  return new AuthHttpClient({
    baseUrl: cfg.authOrigin,
    secret: cfg.internalSecret,
    fetch: createNativeInvokeFetcher(env.INVOKE, 'sys:auth'),
  });
}

export async function resolveBrowserUser(
  ctx: ISiteRequestContext,
): Promise<{ readonly id: string; readonly login: string } | null> {
  if (!ctx.cfg.internalSecret) return null;
  const authority = createSiteAuthClient(ctx.env, ctx.cfg);
  const browser = new IdentityBrowserHttp({
    origin: ctx.url.origin,
    projectId: ctx.project.id,
    authority,
  });
  const token = await browser.access(ctx.request);
  if (!token) return null;
  const profile = await authority.profile(token);
  if (!profile.ok) return null;
  return { id: profile.value.id, login: profile.value.login };
}

export async function checkSiteMember(ctx: ISiteRequestContext, userId: string): Promise<boolean> {
  const res = await invokePlatform(
    ctx,
    `/internal/site-ops/project?subdomain=${encodeURIComponent(ctx.project.subdomain)}&userId=${encodeURIComponent(userId)}`,
  );
  if (res.status !== 200) return false;
  const data = await res.json() as { readonly member?: boolean };
  return Boolean(data.member);
}

export async function handleSiteProject(ctx: ISiteRequestContext): Promise<Response> {
  const user = await resolveBrowserUser(ctx);
  const isEditor = user ? await checkSiteMember(ctx, user.id) : false;
  return Response.json({
    subdomain: ctx.project.subdomain,
    editor: isEditor,
    signedIn: user ? { id: user.id, email: user.login } : null,
    capabilities: {},
  });
}

export async function handleSitePreviewOpen(ctx: ISiteRequestContext): Promise<Response> {
  const token = ctx.url.searchParams.get('token') ?? '';
  const prvRes = await invokePlatform(
    ctx,
    `/internal/site-ops/preview?projectId=${encodeURIComponent(ctx.project.id)}&token=${encodeURIComponent(token)}`,
  );
  if (prvRes.status !== 200) {
    return Response.json({ error: 'PREVIEW_NOT_FOUND' }, { status: 404 });
  }
  const prv = await prvRes.json() as { readonly targetPath: string };
  return new Response(null, {
    status: 303,
    headers: {
      location: `${ctx.url.origin}${prv.targetPath}`,
      'set-cookie': `mosetta-preview=${token}; Path=/; HttpOnly; SameSite=Lax`,
      'cache-control': 'no-store',
    },
  });
}

export async function handleSiteMediaResource(ctx: ISiteRequestContext): Promise<Response> {
  const rest = ctx.url.pathname.slice('/__mosetta__/media/resource/'.length);
  const parts = rest.split('/');
  const resourceId = decodeURIComponent(parts[0] ?? '');
  const incarnation = decodeURIComponent(parts[1] ?? '');
  const metaRes = await invokePlatform(
    ctx,
    `/internal/site-ops/media/get?projectId=${encodeURIComponent(ctx.project.id)}&resourceId=${encodeURIComponent(resourceId)}&incarnation=${encodeURIComponent(incarnation)}`,
  );
  if (metaRes.status !== 200) {
    return Response.json({ error: 'MEDIA_NOT_FOUND' }, { status: 404 });
  }
  const { asset } = await metaRes.json() as {
    readonly asset: {
      readonly content_type: string;
      readonly staging_key: string;
      readonly published: number;
      readonly public_key: string | null;
    };
  };
  if (asset.published === 1 && asset.public_key) {
    return new Response(null, { status: 302, headers: { location: `${ctx.cfg.cdnOrigin}/${asset.public_key}` } });
  }
  const user = await resolveBrowserUser(ctx);
  if (!user) return Response.json({ error: 'PRIVATE_MEDIA' }, { status: 401 });
  if (!(await checkSiteMember(ctx, user.id))) {
    return Response.json({ error: 'PRIVATE_MEDIA' }, { status: 403 });
  }
  const stored = await ctx.env.STORE.get(asset.staging_key, 'projects');
  if (!stored.found) return Response.json({ error: 'MEDIA_BYTES_MISSING' }, { status: 404 });
  const bytes = stored.bodyBase64 !== undefined
    ? decodeBase64Bytes(stored.bodyBase64)
    : new TextEncoder().encode(stored.body ?? '');
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'content-type': asset.content_type, 'cache-control': 'private, no-store' },
  });
}

export async function handleSiteMediaList(ctx: ISiteRequestContext): Promise<Response> {
  const user = await resolveBrowserUser(ctx);
  if (!user) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  if (!(await checkSiteMember(ctx, user.id))) {
    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  }
  const body = await ctx.request.json().catch(() => ({})) as { sha256?: string };
  const query = body.sha256 ? `&sha256=${encodeURIComponent(body.sha256)}` : '';
  const listRes = await invokePlatform(
    ctx,
    `/internal/site-ops/media/list?projectId=${encodeURIComponent(ctx.project.id)}${query}`,
  );
  const data = await listRes.json() as {
    readonly items: readonly {
      readonly resource_id: string;
      readonly incarnation: string;
      readonly sha256: string;
      readonly published: number;
      readonly public_key: string | null;
    }[];
  };
  const items = data.items.map((m) => ({
    resourceId: m.resource_id,
    incarnation: m.incarnation,
    sha256: m.sha256,
    published: m.published === 1,
    ...(m.public_key ? { publicUrl: `${ctx.cfg.cdnOrigin}/${m.public_key}` } : {}),
  }));
  return Response.json({ items });
}

export async function handleSiteRbac(ctx: ISiteRequestContext): Promise<Response> {
  const user = await resolveBrowserUser(ctx);
  if (!user) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  const kind = ctx.url.pathname === '/__mosetta__/members' ? 'members' : 'scopes';
  const reqBody = ctx.request.method === 'POST' ? await ctx.request.text() : undefined;
  return invokePlatform(ctx, `/internal/site-ops/${kind}`, {
    method: ctx.request.method,
    headers: {
      ...(reqBody !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-mosetta-op-project-id': ctx.project.id,
      'x-mosetta-op-user-id': user.id,
    },
    body: reqBody,
  });
}

export async function handleSiteExtensionPoint(ctx: ISiteRequestContext): Promise<Response> {
  const body = await ctx.request.json().catch(() => ({})) as { point?: unknown };
  if (typeof body.point !== 'string' || !EXTENSION_POINT_RE.test(body.point)) {
    return Response.json(
      { error: { code: 'INVALID_EXTENSION_POINT', message: 'Supply a valid namespaced extension point' } },
      { status: 400 },
    );
  }
  return Response.json({ point: body.point, results: [] });
}

export async function handleSiteDistributionExtensions(ctx: ISiteRequestContext): Promise<Response> {
  const user = await resolveBrowserUser(ctx);
  if (!user) return Response.json({ error: { code: 'SIGN_IN_REQUIRED' } }, { status: 401 });
  if (!(await checkSiteMember(ctx, user.id))) {
    return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
  }
  const palette = ctx.url.searchParams.get('palette') ?? '';
  if (!palette) return Response.json({ error: { code: 'INVALID_RELEASE' } }, { status: 400 });
  if (ctx.request.method === 'GET') {
    return Response.json({ palette, version: '0.0.140', source: 'host', owner: true, slots: [], points: [] });
  }
  if (ctx.request.method === 'PATCH') {
    return Response.json(
      { error: { code: 'EXTENSION_NOT_DECLARED', message: 'Extension not declared on release' } },
      { status: 400 },
    );
  }
  return Response.json({ error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405 });
}

export async function handleSiteTelemetryBeacon(ctx: ISiteRequestContext): Promise<Response> {
  const rawBody = ctx.request.method === 'POST' ? new Uint8Array(await ctx.request.arrayBuffer()) : null;
  const pending: ITelemetryEvent[] = [];
  const sink = ctx.cfg.telemetrySecret
    ? {
      emit(events: readonly ITelemetryEvent[]): void {
        pending.push(...events);
      },
      async flush(): Promise<void> {
        if (pending.length === 0) return;
        const batch = pending.splice(0, pending.length);
        await invokePlatform(ctx, '/internal/site-ops/telemetry/emit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ events: batch }),
        });
      },
    }
    : undefined;
  return acceptBeacon(ctx.request, rawBody, {
    projectId: ctx.project.id,
    tokenSecret: ctx.cfg.telemetrySecret || undefined,
    sink,
  });
}
