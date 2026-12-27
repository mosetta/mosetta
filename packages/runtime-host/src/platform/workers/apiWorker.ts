import { IdentityApiAccess, apiIdentityDiscovery } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { runOperatorGc } from '@mosetta/host-platform';
import { constantTimeEqual } from '@mosetta/host-platform/internal';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { NATIVE_STORE_ENDPOINT, nativeStoreProviders } from '../nativeSchema';
import {
  createNativeInvokeFetcher,
  createNativeSqlDatabase,
  createNativeStoreFetch,
} from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';
import { handlePaletteSources } from './apiPaletteRoutes';
import { MCP_CONTENT_TOOLS, mcpText, strArg } from './mcpContentTools';
import type { IApiConfig, IMcpToolOutcome } from './mcpContentTools';
import { MCP_MEDIA_AND_OPS_TOOLS } from './mcpMediaTools';

interface IApiRequestContext {
  readonly request: Request;
  readonly env: INativeWorkerEnv;
  readonly db: ISqlDatabase;
  readonly cfg: IApiConfig;
}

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

const ALL_MCP_TOOLS = { ...MCP_CONTENT_TOOLS, ...MCP_MEDIA_AND_OPS_TOOLS };
const ADVERTISED_MCP_TOOLS = ['list_sites', ...Object.keys(ALL_MCP_TOOLS)];

async function loadApiConfig(env: INativeWorkerEnv, fallbackOrigin: string): Promise<IApiConfig> {
  const [
    authOrigin,
    internalSecret,
    operatorToken,
    projectsDomain,
    s3Origin,
    cdnOrigin,
    s3AccessKeyId,
    s3SecretAccessKey,
  ] = await Promise.all([
    env.SECRETS.get('IDENTITY_ISSUER'),
    env.SECRETS.get('IDENTITY_INTERNAL_SECRET'),
    env.SECRETS.get('MOSETTA_OPERATOR_TOKEN'),
    env.SECRETS.get('PROJECTS_DOMAIN'),
    env.SECRETS.get('S3_PUBLIC_ORIGIN'),
    env.SECRETS.get('CDN_PUBLIC_ORIGIN'),
    env.SECRETS.get('S3_ACCESS_KEY_ID'),
    env.SECRETS.get('S3_SECRET_ACCESS_KEY'),
  ]);
  return {
    authOrigin: authOrigin ?? fallbackOrigin,
    internalSecret: internalSecret ?? '',
    operatorToken: operatorToken ?? '',
    projectsDomain: projectsDomain ?? 'mosetta.local',
    s3Origin: s3Origin ?? fallbackOrigin,
    cdnOrigin: cdnOrigin ?? fallbackOrigin,
    s3AccessKeyId: s3AccessKeyId ?? '',
    s3SecretAccessKey: s3SecretAccessKey ?? '',
  };
}

function bearerTokenOf(request: Request): string | null {
  const auth = request.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

async function authenticateBearer(
  ctx: Pick<IApiRequestContext, 'request' | 'env' | 'cfg'>,
): Promise<{ readonly id: string; readonly login: string } | null> {
  if (!bearerTokenOf(ctx.request) || !ctx.cfg.internalSecret) return null;
  const consumerEnv: IIdentityConsumerEnv = {
    IDENTITY_ISSUER: ctx.cfg.authOrigin,
    IDENTITY_AUDIENCE: 'mosetta',
    IDENTITY_INTERNAL_SECRET: ctx.cfg.internalSecret,
    IDENTITY_AUTHORITY: createNativeInvokeFetcher(ctx.env.INVOKE, 'sys:auth'),
    AUTHORIZATION_TTL_MS: '0',
  };
  try {
    const access = new IdentityApiAccess(ctx.request, consumerEnv, { projectsDomain: ctx.cfg.projectsDomain });
    const person = await access.person();
    return { id: person.id, login: person.login };
  } catch {
    // safe: invalid, expired, or revoked Bearer credentials map cleanly to 401
    return null;
  }
}

async function isMember(db: ISqlDatabase, projectId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM grants WHERE project_id = ? AND user_id = ? LIMIT 1')
    .bind(projectId, userId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

async function dispatchMcpTool(
  ctx: IApiRequestContext,
  caller: { readonly id: string; readonly login: string },
  call: { readonly name: string; readonly args: Record<string, unknown> },
): Promise<IMcpToolOutcome> {
  const registry = new SqlRegistry(ctx.db);
  if (call.name === 'list_sites') {
    const memberships = await registry.listFor({ id: caller.id });
    const sites = memberships
      .filter(({ project }) => project.status === 'active' && !project.retired)
      .map(({ project }) => ({ id: project.id, subdomain: project.subdomain }));
    return { result: mcpText({ sites }) };
  }

  const siteName = typeof call.args.site === 'string' ? call.args.site.trim() : '';
  const project = siteName ? await registry.bySubdomain(siteName) : null;
  if (!project || project.status !== 'active') {
    return { isError: true, error: `Site "${siteName}" not found` };
  }
  if (!(await isMember(ctx.db, project.id, caller.id))) {
    return { isError: true, error: 'FORBIDDEN' };
  }

  const handler = ALL_MCP_TOOLS[call.name];
  if (!handler) return { isError: true, error: `Unknown MCP tool "${call.name}"` };
  return handler({
    args: call.args,
    project,
    db: ctx.db,
    env: ctx.env,
    cfg: ctx.cfg,
    nowIso: new Date().toISOString(),
  });
}

async function handleMcpRequest(ctx: IApiRequestContext): Promise<Response> {
  const caller = await authenticateBearer(ctx);
  if (!caller) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  const rpc = await ctx.request.json().catch(() => ({})) as {
    id?: unknown;
    method?: string;
    params?: Record<string, unknown>;
  };

  if (rpc.method === 'initialize') {
    return Response.json({
      jsonrpc: '2.0',
      id: rpc.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
    });
  }
  if (rpc.method === 'tools/list') {
    return Response.json({
      jsonrpc: '2.0',
      id: rpc.id,
      result: { tools: ADVERTISED_MCP_TOOLS.map((name) => ({ name })) },
    });
  }
  if (rpc.method === 'tools/call') {
    const outcome = await dispatchMcpTool(ctx, caller, {
      name: strArg(rpc.params?.name),
      args: (rpc.params?.arguments ?? {}) as Record<string, unknown>,
    });
    if (outcome.isError) {
      return Response.json({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { isError: true, content: [{ type: 'text', text: outcome.error ?? 'Error' }] },
      });
    }
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: outcome.result });
  }
  return Response.json(
    { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } },
    { status: 400 },
  );
}

async function handleOperatorGc(ctx: IApiRequestContext): Promise<Response> {
  const token = bearerTokenOf(ctx.request);
  if (!token) return Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 });
  if (!ctx.cfg.operatorToken || !constantTimeEqual(token, ctx.cfg.operatorToken)) {
    return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
  }
  const raw = await ctx.request.json().catch(() => ({})) as Record<string, unknown>;
  const apply = raw.apply === true && raw.dryRun !== true;
  const result = await runOperatorGc({
    database: ctx.db,
    providers: (project: IProjectRecord) => nativeStoreProviders(project, NATIVE_STORE_ENDPOINT),
    contentFetch: createNativeStoreFetch(ctx.env.STORE, NATIVE_STORE_ENDPOINT),
    apply,
    projectSubdomain: typeof raw.project === 'string' ? raw.project : undefined,
  });
  return Response.json(result);
}

async function handleCreateProject(ctx: IApiRequestContext): Promise<Response> {
  const payload = await ctx.request.json() as ICreateProjectPayload;
  const subdomain = payload.subdomain?.trim().toLowerCase() ?? '';
  if (!subdomain) return Response.json({ ok: false, error: 'subdomain is required' }, { status: 400 });
  const registry = new SqlRegistry(ctx.db);
  const owner = await registry.signIn({
    issuer: ctx.cfg.authOrigin,
    subject: payload.ownerId?.trim() || 'owner-local',
    login: payload.ownerEmail?.trim() || 'owner@mosetta.local',
  });
  const created = await registry.create({
    subdomain,
    owner: { id: owner.id },
    status: payload.status ?? 'active',
    newcomerLimit: 10,
  });
  if (!created.ok) return Response.json({ ok: false, code: created.code, error: created.message }, { status: 409 });
  return Response.json({ ok: true, project: created.project }, { status: 201 });
}

async function handlePublishAsset(ctx: IApiRequestContext, projectId: string): Promise<Response> {
  const payload = await ctx.request.json() as IPublishAssetPayload;
  const rawKey = payload.key?.trim().replace(/^\/+/, '') ?? '';
  if (!rawKey || payload.body === undefined) {
    return Response.json({ ok: false, error: 'key and body are required' }, { status: 400 });
  }
  const fullKey = rawKey.startsWith(`projects/${projectId}/`) ? rawKey : `projects/${projectId}/${rawKey}`;
  const bucket = payload.bucket?.trim() || 'code';
  const res = await ctx.env.STORE.put(fullKey, payload.body, {
    bucket,
    contentType: payload.contentType ?? 'application/javascript; charset=utf-8',
  });
  return Response.json({ ok: true, bucket, key: fullKey, size: res.size, etag: res.etag }, { status: 201 });
}

async function handleStaticApiGet(ctx: IApiRequestContext, pathname: string): Promise<Response | null> {
  if (ctx.request.method !== 'GET') return null;
  if (pathname === '/.well-known/oauth-protected-resource') {
    return apiIdentityDiscovery(ctx.request, ctx.cfg.authOrigin) ?? Response.json({ ok: false }, { status: 404 });
  }
  if (pathname === '/v1/health') {
    const row = await ctx.db.prepare('SELECT COUNT(*) AS count FROM projects').first<{ count: number }>();
    return Response.json({ ok: true, role: 'sys:api', projectCount: Number(row?.count ?? 0) });
  }
  if (pathname === '/v1/projects') {
    const { results } = await ctx.db
      .prepare('SELECT id, subdomain, status, mode, created_at FROM projects ORDER BY created_at DESC LIMIT 100')
      .all<{ id: string; subdomain: string; status: string; mode: string; created_at: string }>();
    return Response.json({ ok: true, projects: results });
  }
  return null;
}

/**
 * System role `sys:api` — runs unmodified `@mosetta/tenancy` (`SqlRegistry`),
 * `@mosetta/auth-service` (`IdentityApiAccess`, `apiIdentityDiscovery`), `@mosetta/stores`
 * (`presignUrl`), and `@mosetta/host-platform` (`runOperatorGc`) inside a `PoolClass::System`
 * V8 isolate over zero-hop `mosetta-sql` (`registry.sqlite`) and `mosetta-storage`.
 */
export async function handleApiRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const ctx: IApiRequestContext = {
    request,
    env,
    db: createNativeSqlDatabase(env.DATABASE),
    cfg: await loadApiConfig(env, url.origin),
  };

  const getReply = await handleStaticApiGet(ctx, url.pathname);
  if (getReply) return getReply;

  if (request.method === 'POST' && url.pathname === '/v1/projects') return handleCreateProject(ctx);
  if (request.method === 'POST' && url.pathname === '/mcp') return handleMcpRequest(ctx);
  if (request.method === 'POST' && url.pathname === '/v1/operator/gc') return handleOperatorGc(ctx);

  const paletteMatch = /^\/v1\/palettes\/([a-z0-9-]+)\/(sources|check)$/.exec(url.pathname);
  if (paletteMatch) {
    const caller = await authenticateBearer(ctx);
    if (!caller) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    return handlePaletteSources({
      request,
      db: ctx.db,
      callerId: caller.id,
      subdomain: paletteMatch[1],
      action: paletteMatch[2] as 'sources' | 'check',
    });
  }

  const publishMatch = /^\/v1\/projects\/([^/]+)\/assets$/.exec(url.pathname);
  if (request.method === 'POST' && publishMatch) return handlePublishAsset(ctx, publishMatch[1]);

  return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
}

export default { fetch: handleApiRequest };
