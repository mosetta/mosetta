import { apiIdentityDiscovery } from '@mosetta/auth-service';
import { SqlRegistry } from '@mosetta/tenancy';
import { createNativeSqlDatabase } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';

interface ICreateProjectPayload {
  readonly subdomain?: string;
  readonly ownerId?: string;
  readonly ownerEmail?: string;
  readonly status?: 'active' | 'provisioning';
}

interface IPublishAssetPayload {
  readonly key?: string;
  readonly body?: string;
  readonly contentType?: string;
  readonly bucket?: string;
}

async function handleCreateProject(
  request: Request,
  registry: SqlRegistry,
  issuer: string,
): Promise<Response> {
  const payload = await request.json() as ICreateProjectPayload;
  const subdomain = payload.subdomain?.trim().toLowerCase() ?? '';
  if (!subdomain) {
    return Response.json({ ok: false, error: 'subdomain is required' }, { status: 400 });
  }
  const subject = payload.ownerId?.trim() || 'owner-local';
  const email = payload.ownerEmail?.trim() || 'owner@mosetta.local';
  const owner = await registry.signIn({ issuer, subject, login: email });
  const created = await registry.create({
    subdomain,
    owner: { id: owner.id },
    status: payload.status ?? 'active',
    newcomerLimit: 10,
  });
  if (!created.ok) {
    return Response.json({ ok: false, code: created.code, error: created.message }, { status: 409 });
  }
  return Response.json({ ok: true, project: created.project }, { status: 201 });
}

async function handleListProjects(env: INativeWorkerEnv): Promise<Response> {
  const db = createNativeSqlDatabase(env.DATABASE);
  const { results } = await db
    .prepare('SELECT id, subdomain, status, mode, created_at FROM projects ORDER BY created_at DESC LIMIT 100')
    .all<{ id: string; subdomain: string; status: string; mode: string; created_at: string }>();
  return Response.json({ ok: true, projects: results });
}

async function handlePublishAsset(
  request: Request,
  projectId: string,
  env: INativeWorkerEnv,
): Promise<Response> {
  const payload = await request.json() as IPublishAssetPayload;
  const rawKey = payload.key?.trim().replace(/^\/+/, '') ?? '';
  if (!rawKey || payload.body === undefined) {
    return Response.json({ ok: false, error: 'key and body are required' }, { status: 400 });
  }
  const fullKey = rawKey.startsWith(`projects/${projectId}/`) ? rawKey : `projects/${projectId}/${rawKey}`;
  const bucket = payload.bucket?.trim() || 'code';
  const res = await env.STORE.put(fullKey, payload.body, {
    bucket,
    contentType: payload.contentType ?? 'application/javascript; charset=utf-8',
  });
  return Response.json({ ok: true, bucket, key: fullKey, size: res.size, etag: res.etag }, { status: 201 });
}

async function handleHealth(env: INativeWorkerEnv): Promise<Response> {
  const db = createNativeSqlDatabase(env.DATABASE);
  const row = await db.prepare('SELECT COUNT(*) AS count FROM projects').first<{ count: number }>();
  return Response.json({ ok: true, role: 'sys:api', projectCount: Number(row?.count ?? 0) });
}

/**
 * System role `sys:api` — runs unmodified `@mosetta/tenancy` (`SqlRegistry`) and
 * `@mosetta/auth-service` discovery inside a `PoolClass::System` V8 isolate over zero-hop
 * `mosetta-sql` (`registry.sqlite`) and `mosetta-storage`.
 */
export async function handleApiRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    const authOrigin = (await env.SECRETS.get('IDENTITY_ISSUER')) ?? url.origin;
    return apiIdentityDiscovery(request, authOrigin) ?? Response.json({ ok: false }, { status: 404 });
  }
  if (request.method === 'GET' && url.pathname === '/v1/health') return handleHealth(env);
  if (request.method === 'GET' && url.pathname === '/v1/projects') return handleListProjects(env);
  if (request.method === 'POST' && url.pathname === '/v1/projects') {
    const authOrigin = (await env.SECRETS.get('IDENTITY_ISSUER')) ?? url.origin;
    const registry = new SqlRegistry(createNativeSqlDatabase(env.DATABASE));
    return handleCreateProject(request, registry, authOrigin);
  }
  const publishMatch = /^\/v1\/projects\/([^/]+)\/assets$/.exec(url.pathname);
  if (request.method === 'POST' && publishMatch) {
    return handlePublishAsset(request, publishMatch[1], env);
  }
  return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
}

export default {
  fetch: handleApiRequest,
};
