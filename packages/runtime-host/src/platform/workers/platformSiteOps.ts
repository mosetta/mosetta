import { PermissionCatalogue } from '@mosetta/content/access';
import { handleMembers, handleScopes } from '@mosetta/host-platform';
import { InternalSecretGuard } from '@mosetta/host-platform/internal';
import type { IMembersHere, IScopesHere } from '@mosetta/host-platform';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IRoleActor } from '@mosetta/tenancy';
import { isProjectMember } from './platformCabinet';
import type { IPlatformRequestContext } from './platformCabinet';

function buildMembersDoor(registry: SqlRegistry, projectId: string): IMembersHere {
  const defaultPermissions = new PermissionCatalogue().entries();
  return {
    state: () => registry.roleState(projectId),
    members: () => registry.members(projectId),
    scopes: () => registry.scopes(projectId),
    permissions: () => Promise.resolve(defaultPermissions),
    change: (...args) => registry.changeRoles(projectId, ...args),
  };
}

function buildScopesDoor(registry: SqlRegistry, projectId: string): IScopesHere {
  const defaultPermissions = new PermissionCatalogue().entries();
  return {
    scopes: () => registry.scopes(projectId),
    state: () => registry.roleState(projectId),
    permissions: () => Promise.resolve(defaultPermissions),
    change: async (revision, _actor, change) => {
      if (change.do === 'create') return registry.createScope(projectId, change.fields, revision);
      if (change.do === 'update') {
        return registry.updateScope(projectId, change.scopeId, change.scopeRevision, change.fields, revision);
      }
      const res = await registry.deleteScope(projectId, change.scopeId, change.scopeRevision, revision);
      return res.ok ? { ok: true, scopeId: change.scopeId } : res;
    },
  };
}

async function handleInternalProject(ctx: IPlatformRequestContext, registry: SqlRegistry): Promise<Response> {
  const subdomain = ctx.url.searchParams.get('subdomain') ?? '';
  const userId = ctx.url.searchParams.get('userId') ?? '';
  const project = await registry.bySubdomain(subdomain);
  if (!project || project.status !== 'active') return Response.json({ found: false }, { status: 404 });
  const member = userId ? await isProjectMember(ctx.db, project.id, userId) : false;
  return Response.json({
    found: true,
    project: { id: project.id, subdomain: project.subdomain, status: project.status },
    member,
  });
}

async function handleInternalRender(ctx: IPlatformRequestContext): Promise<Response> {
  const projectId = ctx.url.searchParams.get('projectId') ?? '';
  const reqPath = ctx.url.searchParams.get('path') ?? '/';
  const previewTok = ctx.url.searchParams.get('previewToken') ?? '';
  if (previewTok) {
    const prv = await ctx.db.prepare(
      'SELECT page_name, draft_id, expires_at FROM native_previews WHERE token = ? AND project_id = ? LIMIT 1',
    ).bind(previewTok, projectId).first<{ page_name: string; draft_id: string; expires_at: number }>();
    if (prv && prv.expires_at > Date.now()) {
      const draft = await ctx.db.prepare(
        'SELECT title, body_text, pattern FROM native_drafts WHERE draft_id = ? AND project_id = ? LIMIT 1',
      ).bind(prv.draft_id, projectId).first<{ title: string; body_text: string; pattern: string }>();
      if (draft) {
        return Response.json({
          found: true,
          preview: true,
          pageName: prv.page_name,
          pattern: draft.pattern,
          title: draft.title,
          text: draft.body_text,
        });
      }
    }
  }
  const page = await ctx.db.prepare(
    'SELECT name, pattern, title, body_text FROM native_pages WHERE project_id = ? AND kind = \'pages\' AND live_rev IS NOT NULL AND (pattern = ? OR (\'/\' || name) = ?) LIMIT 1',
  ).bind(projectId, reqPath, reqPath).first<{ name: string; pattern: string; title: string; body_text: string }>();
  if (!page) return Response.json({ found: false }, { status: 404 });
  return Response.json({
    found: true,
    preview: false,
    pageName: page.name,
    pattern: page.pattern,
    title: page.title,
    text: page.body_text,
  });
}

async function handleInternalPreview(ctx: IPlatformRequestContext): Promise<Response> {
  const projectId = ctx.url.searchParams.get('projectId') ?? '';
  const token = ctx.url.searchParams.get('token') ?? '';
  const prv = await ctx.db.prepare(
    'SELECT page_name, draft_id, expires_at FROM native_previews WHERE token = ? AND project_id = ? LIMIT 1',
  ).bind(token, projectId).first<{ page_name: string; draft_id: string; expires_at: number }>();
  if (!prv || prv.expires_at <= Date.now()) return Response.json({ found: false }, { status: 404 });
  const page = await ctx.db.prepare(
    'SELECT pattern FROM native_pages WHERE project_id = ? AND name = ? LIMIT 1',
  ).bind(projectId, prv.page_name).first<{ pattern: string }>();
  return Response.json({ found: true, targetPath: page?.pattern ?? `/${prv.page_name}` });
}

async function handleInternalMediaGet(ctx: IPlatformRequestContext): Promise<Response> {
  const projectId = ctx.url.searchParams.get('projectId') ?? '';
  const resourceId = ctx.url.searchParams.get('resourceId') ?? '';
  const incarnation = ctx.url.searchParams.get('incarnation') ?? '';
  const row = await ctx.db.prepare(
    'SELECT resource_id, incarnation, sha256, content_type, size, staging_key, published, public_key FROM native_media_assets WHERE project_id = ? AND resource_id = ? AND incarnation = ? LIMIT 1',
  ).bind(projectId, resourceId, incarnation).first<{
    resource_id: string;
    incarnation: string;
    sha256: string;
    content_type: string;
    size: number;
    staging_key: string;
    published: number;
    public_key: string | null;
  }>();
  if (!row) return Response.json({ found: false }, { status: 404 });
  return Response.json({ found: true, asset: row });
}

async function handleInternalMediaList(ctx: IPlatformRequestContext): Promise<Response> {
  const projectId = ctx.url.searchParams.get('projectId') ?? '';
  const sha256 = ctx.url.searchParams.get('sha256') ?? '';
  type MediaRow = {
    resource_id: string;
    incarnation: string;
    sha256: string;
    published: number;
    public_key: string | null;
  };
  const stmt = sha256
    ? ctx.db.prepare(
      'SELECT resource_id, incarnation, sha256, published, public_key FROM native_media_assets WHERE project_id = ? AND sha256 = ?',
    ).bind(projectId, sha256)
    : ctx.db.prepare(
      'SELECT resource_id, incarnation, sha256, published, public_key FROM native_media_assets WHERE project_id = ?',
    ).bind(projectId);
  const { results } = await stmt.all<MediaRow>();
  return Response.json({ items: results });
}

async function handleInternalRbac(
  ctx: IPlatformRequestContext,
  registry: SqlRegistry,
  subpath: 'members' | 'scopes',
): Promise<Response> {
  const projectId = ctx.request.headers.get('x-mosetta-op-project-id') ?? '';
  const userId = ctx.request.headers.get('x-mosetta-op-user-id') ?? '';
  if (!projectId || !userId) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  if (!(await isProjectMember(ctx.db, projectId, userId))) {
    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  }
  const actor: IRoleActor = { userId };
  return subpath === 'members'
    ? handleMembers(ctx.request, buildMembersDoor(registry, projectId), actor)
    : handleScopes(ctx.request, buildScopesDoor(registry, projectId), actor);
}

async function handleInternalTelemetryEmit(ctx: IPlatformRequestContext): Promise<Response> {
  const body = await ctx.request.json().catch(() => ({})) as {
    events?: readonly {
      projectId?: string;
      traceId?: string;
      name?: string;
      stage?: string;
      kind?: string;
      attrs?: Record<string, unknown>;
      ts?: number;
    }[];
  };
  const events = body.events ?? [];
  if (events.length > 0) {
    await ctx.db.batch(
      events.map((ev) => ctx.db.prepare(
        'INSERT INTO native_telemetry_events (project_id, trace_id, name, stage, kind, attrs_json, ts_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(
        ev.projectId ?? '',
        ev.traceId ?? '',
        ev.name ?? 'event',
        ev.stage ?? 'client',
        ev.kind ?? 'event',
        JSON.stringify(ev.attrs ?? {}),
        typeof ev.ts === 'number' ? ev.ts : Date.now(),
      )),
    );
  }
  return Response.json({ ok: true, stored: events.length });
}

async function handleInternalSitemap(ctx: IPlatformRequestContext): Promise<Response> {
  const projectId = ctx.url.searchParams.get('projectId') ?? '';
  const { results } = await ctx.db.prepare(
    'SELECT pattern FROM native_pages WHERE project_id = ? AND kind = \'pages\' AND live_rev IS NOT NULL ORDER BY pattern',
  ).bind(projectId).all<{ pattern: string }>();
  return Response.json({ patterns: results.map((r) => r.pattern) });
}

type TInternalSiteOpHandler = (ctx: IPlatformRequestContext, registry: SqlRegistry) => Promise<Response>;

const INTERNAL_SITE_OP_ROUTES: Readonly<Record<string, TInternalSiteOpHandler>> = {
  'GET project': (ctx, registry) => handleInternalProject(ctx, registry),
  'GET render': (ctx) => handleInternalRender(ctx),
  'GET preview': (ctx) => handleInternalPreview(ctx),
  'GET sitemap': (ctx) => handleInternalSitemap(ctx),
  'GET media/get': (ctx) => handleInternalMediaGet(ctx),
  'GET media/list': (ctx) => handleInternalMediaList(ctx),
  'GET members': (ctx, registry) => handleInternalRbac(ctx, registry, 'members'),
  'POST members': (ctx, registry) => handleInternalRbac(ctx, registry, 'members'),
  'GET scopes': (ctx, registry) => handleInternalRbac(ctx, registry, 'scopes'),
  'POST scopes': (ctx, registry) => handleInternalRbac(ctx, registry, 'scopes'),
  'POST telemetry/emit': (ctx) => handleInternalTelemetryEmit(ctx),
};

export async function handleInternalSiteOps(ctx: IPlatformRequestContext): Promise<Response | null> {
  if (!ctx.url.pathname.startsWith('/internal/site-ops/')) return null;
  const denied = new InternalSecretGuard(ctx.cfg.internalSecret).check(ctx.request);
  if (denied) return denied;

  const subpath = ctx.url.pathname.slice('/internal/site-ops/'.length);
  const handler = INTERNAL_SITE_OP_ROUTES[`${ctx.request.method} ${subpath}`];
  if (!handler) return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
  return handler(ctx, new SqlRegistry(ctx.db));
}
