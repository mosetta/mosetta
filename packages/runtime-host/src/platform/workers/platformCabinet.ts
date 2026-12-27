import { AuthHttpClient, IdentityBrowserHttp } from '@mosetta/auth-service';
import { SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { EMPTY_CODE_INDEX_JSON, sealSecretValue } from '../nativeSchema';
import { createNativeInvokeFetcher } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';

export interface IPlatformConfig {
  readonly authOrigin: string;
  readonly apiOrigin: string;
  readonly codeOrigin: string;
  readonly platformOrigin: string;
  readonly platformDomain: string;
  readonly projectsDomain: string;
  readonly internalSecret: string;
  readonly secretsKek: string;
}

export interface IPlatformRequestContext {
  readonly request: Request;
  readonly url: URL;
  readonly env: INativeWorkerEnv;
  readonly db: ISqlDatabase;
  readonly cfg: IPlatformConfig;
}

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function createAuthBinding(env: INativeWorkerEnv, cfg: IPlatformConfig): AuthHttpClient {
  return new AuthHttpClient({
    baseUrl: cfg.authOrigin,
    secret: cfg.internalSecret,
    fetch: createNativeInvokeFetcher(env.INVOKE, 'sys:auth'),
  });
}

export async function resolveBrowserPerson(
  ctx: Pick<IPlatformRequestContext, 'request' | 'env' | 'cfg'>,
  origin: string,
): Promise<{ readonly id: string; readonly login: string } | null> {
  if (!ctx.cfg.internalSecret) return null;
  const authority = createAuthBinding(ctx.env, ctx.cfg);
  const browser = new IdentityBrowserHttp({ origin, authority });
  const token = await browser.access(ctx.request);
  if (!token) return null;
  const profileReply = await authority.profile(token);
  if (!profileReply.ok) return null;
  return { id: profileReply.value.id, login: profileReply.value.login };
}

export async function isProjectMember(db: ISqlDatabase, projectId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM grants WHERE project_id = ? AND user_id = ? LIMIT 1')
    .bind(projectId, userId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

async function handleCreateSiteAction(
  ctx: IPlatformRequestContext,
  person: { readonly id: string; readonly login: string },
  payload: Record<string, unknown>,
): Promise<Response> {
  const subdomain = typeof payload.subdomain === 'string' ? payload.subdomain.trim() : '';
  if (!subdomain || !SUBDOMAIN_RE.test(subdomain)) {
    return Response.json({ ok: false, code: 'VALIDATION_ERROR', error: 'Invalid subdomain' }, { status: 400 });
  }
  const registry = new SqlRegistry(ctx.db);
  const created = await registry.create({
    subdomain,
    owner: { id: person.id },
    status: 'active',
    newcomerLimit: 10,
  });
  if (!created.ok) {
    return Response.json({ ok: false, code: created.code, error: created.message }, { status: 409 });
  }
  const nowIso = new Date().toISOString();
  const sampleComponent = 'import { defineComponentSide } from \'@mosetta/react\';\nexport default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });\n';
  await ctx.db.batch([
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_pages (project_id, kind, name, pattern, live_rev, title, body_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(created.project.id, 'pages', 'home', '/', 1, 'Home', `Welcome to ${subdomain}`, nowIso),
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_palette_sources (project_id, file_path, content, snapshot) VALUES (?, ?, ?, ?)',
    ).bind(
      created.project.id,
      'package.json',
      JSON.stringify({ name: subdomain, version: '0.0.1', exports: { './hello': './tiles/hello/hello.component.tsx' }, mosetta: {} }, null, 2),
      1,
    ),
    ctx.db.prepare(
      'INSERT OR REPLACE INTO native_palette_sources (project_id, file_path, content, snapshot) VALUES (?, ?, ?, ?)',
    ).bind(created.project.id, 'tiles/hello/hello.component.tsx', sampleComponent, 1),
  ]);
  await ctx.env.STORE.put(`projects/${subdomain}/index.json`, EMPTY_CODE_INDEX_JSON, {
    bucket: 'code',
    contentType: 'application/json; charset=utf-8',
  });
  return Response.json({ ok: true, id: created.project.id, subdomain: created.project.subdomain });
}

export async function handleCabinetAction(ctx: IPlatformRequestContext, actionName: string): Promise<Response> {
  const person = await resolveBrowserPerson(ctx, ctx.cfg.platformOrigin);
  if (!person) {
    return Response.json({ ok: false, code: 'UNAUTHORIZED', error: 'Sign in required' }, { status: 401 });
  }
  const registry = new SqlRegistry(ctx.db);
  const payload = await ctx.request.json().catch(() => ({})) as Record<string, unknown>;

  if (actionName === 'myAccount') {
    const memberships = await registry.listFor({ id: person.id });
    const projects = memberships
      .filter(({ project }) => project.status === 'active' && !project.retired)
      .map(({ project }) => ({ id: project.id, subdomain: project.subdomain, status: project.status }));
    return Response.json({
      ok: true,
      account: { id: person.id, login: person.login, owned: projects.length, limit: 10, projects },
    });
  }
  if (actionName === 'createSite') {
    return handleCreateSiteAction(ctx, person, payload);
  }
  if (actionName === 'removeSite') {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    const confirm = typeof payload.confirm === 'string' ? payload.confirm.trim() : '';
    const project = id ? await registry.byId(id) : (confirm ? await registry.bySubdomain(confirm) : null);
    if (!project || (confirm && project.subdomain !== confirm)) {
      return Response.json({ ok: false, code: 'NOT_FOUND', error: 'Site not found' }, { status: 404 });
    }
    if (!(await isProjectMember(ctx.db, project.id, person.id))) {
      return Response.json({ ok: false, code: 'FORBIDDEN', error: 'Forbidden' }, { status: 403 });
    }
    await registry.remove(project.id);
    return Response.json({ ok: true, removed: project.subdomain });
  }
  return Response.json({ ok: false, code: 'ACTION_NOT_FOUND', error: 'Action not found' }, { status: 404 });
}

export async function handleSiteSecrets(ctx: IPlatformRequestContext, subdomain: string): Promise<Response> {
  const person = await resolveBrowserPerson(ctx, ctx.cfg.platformOrigin);
  if (!person) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  const project = await new SqlRegistry(ctx.db).bySubdomain(subdomain);
  if (!project || project.status !== 'active') return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
  if (!(await isProjectMember(ctx.db, project.id, person.id))) {
    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  if (ctx.request.method === 'PUT') {
    const body = await ctx.request.json().catch(() => ({})) as {
      scope?: string;
      name?: string;
      value?: string;
      secret?: boolean;
    };
    const scope = body.scope?.trim() || '/app';
    const name = body.name?.trim() || '';
    if (!name) return Response.json({ error: 'name is required' }, { status: 400 });
    const isSecret = body.secret !== false;
    const rawValue = typeof body.value === 'string' ? body.value : '';
    const sealed = await sealSecretValue(rawValue, ctx.cfg.secretsKek);
    await ctx.db.prepare(
      'INSERT OR REPLACE INTO native_site_secrets (project_id, scope, name, secret, sealed_value, plain_value, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      project.id,
      scope,
      name,
      isSecret ? 1 : 0,
      sealed,
      isSecret ? null : rawValue,
      new Date().toISOString(),
    ).run();
    return Response.json({ ok: true });
  }

  if (ctx.request.method === 'GET') {
    const { results } = await ctx.db.prepare(
      'SELECT scope, name, secret, plain_value FROM native_site_secrets WHERE project_id = ? ORDER BY scope, name',
    ).bind(project.id).all<{ scope: string; name: string; secret: number; plain_value: string | null }>();
    const entries = results.map((row) => ({
      scope: row.scope,
      name: row.name,
      secret: row.secret === 1,
      ...(row.secret === 1 ? {} : { value: row.plain_value ?? '' }),
    }));
    return Response.json({ entries });
  }

  return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
}
