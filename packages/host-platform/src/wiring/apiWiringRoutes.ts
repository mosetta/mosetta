import { IdentityError } from '@mosetta/identity';
import { authorizeOperator } from './operatorAuthorization';
import { databaseOf } from '@mosetta/server-action/server';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { SqlResourceReconciler } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { reconcileCatalogue } from '../authorities/catalogueRecovery';
import { systemPageCommand } from '../authorities/content/systemPageBundle';
import { PURGE_CODE_PATH, purgeRetiredCode } from '../gc/projectPurge';
import { operatorGcApi } from '../gc/gcApi';
import type { IRootCodeIoConfig } from '../authorities/codeIoRuntime';
import { closedTo } from '../host/addressGate';
import { ProjectConfigError } from '../host/hostConfigTypes';
import { handleApiSourceMap } from './apiSourceMap';
import { INTERNAL_SECRET_HEADER, InternalSecretGuard, stripInternalHeaders } from '../internal/internalAuth';
import { apiIdentityFailure } from '../platform/apiAccess';
import type { IApiIdentity } from '../platform/apiAccess';
import { ApiConfigError, serveApi } from '../platform/apiHost';
import { applyRegistrySchema } from '../platform/registryDatabase';
import { projectAddressListOf } from './hostWiring';
import { apiInternalSecretOf } from './apiWiringConfig';
import type { IApiMigrationTarget, IPortableApiEnv, IServiceBinding } from './apiWiringConfig';
import { createApiHost } from './apiWiringHost';
import type { IPortableApiReady } from './apiWiringReach';

interface IApiOperatorOptions {
  readonly target: () => IApiMigrationTarget | null;
  readonly createIdentity: (request: Request, projectsDomain?: string) => IApiIdentity;
  readonly internalSecret: string | undefined;
  readonly platformBinding: () => IServiceBinding | null;
  readonly codeIo?: () => IRootCodeIoConfig;
  readonly platformInternalOrigin?: string;
}

export interface IApiGatewayOptions {
  readonly env: IPortableApiEnv;
  readonly ctx?: IHostContext;
  readonly clientIp?: (request: Request) => string | undefined;
  readonly clientIpHeader?: string;
  readonly scheme?: 'http' | 'https';
  readonly identityDiscovery: (request: Request) => Response | null;
  readonly migrationTarget: () => IApiMigrationTarget | null;
  readonly createIdentity: (request: Request, projectsDomain?: string) => IApiIdentity;
  readonly readyOf: () => IPortableApiReady;
  readonly mcpPath?: string;
  readonly serveMcp?: (
    ...args: [request: Request, ready: IPortableApiReady, identity: IApiIdentity, ctx?: IHostContext]
  ) => Promise<Response>;
}

const PRIVATE_NO_STORE = { headers: { 'cache-control': 'private, no-store' } } as const;

async function readOptionalProjectId(request: Request): Promise<string | undefined> {
  const body = await request.clone().json().catch(() => null) as { projectId?: unknown } | null;
  return typeof body?.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
}

async function handleOperatorInspect(rawDb: ISqlDatabase): Promise<Response> {
  const [ioOps, ioCats, creations, tech, origin] = await Promise.all([
    rawDb.prepare('SELECT operation_id, project_id, target_name, state FROM project_io_operations WHERE state <> \'completed\' LIMIT 20').all(),
    rawDb.prepare('SELECT c.operation_id,c.brand,c.state,c.deadline_ms,p.digest AS plan_digest FROM project_io_catalogues c '
      + 'LEFT JOIN project_io_catalogue_plans p USING(operation_id) WHERE c.state <> \'completed\' LIMIT 20').all(),
    rawDb.prepare('SELECT id, project_id, template_project_id, state, json_extract(project_json, \'$.subdomain\') AS subdomain FROM project_creations WHERE state <> \'completed\' LIMIT 20').all(),
    rawDb.prepare('SELECT proof_digest, consumer_project_id, publisher_project_id, state FROM service_technical_attempts WHERE state <> \'completed\' LIMIT 20').all(),
    rawDb.prepare('SELECT deployment_id, revision, enabled FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').first(),
  ]);
  return Response.json({
    ok: true,
    ioOps: ioOps.results,
    ioCats: ioCats.results,
    creations: creations.results,
    tech: tech.results,
    origin,
  }, PRIVATE_NO_STORE);
}

async function readOptionalMigrationScope(request: Request): Promise<{ readonly projectId?: string; readonly projectSubdomain?: string }> {
  const body = await request.clone().json().catch(() => null) as { projectId?: unknown; projectSubdomain?: unknown } | null;
  const projectId = typeof body?.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
  const projectSubdomain = typeof body?.projectSubdomain === 'string' && body.projectSubdomain.trim() ? body.projectSubdomain.trim() : undefined;
  return { ...(projectId ? { projectId } : {}), ...(projectSubdomain ? { projectSubdomain } : {}) };
}

async function handleOperatorManifestRebuild(
  request: Request,
  applied: Awaited<ReturnType<typeof applyRegistrySchema>>,
  options: IApiOperatorOptions,
): Promise<Response> {
  const secret = options.internalSecret;
  let platformBinding: IServiceBinding | null = null;
  try {
    platformBinding = options.platformBinding();
  } catch {
    // fallback: unavailable platform binding reports INVALID_CONFIG cleanly
    platformBinding = null;
  }
  if (!platformBinding || !secret) {
    return Response.json({ ok: false, applied, error: { code: 'INVALID_CONFIG', message: 'Platform binding is not configured' } }, { status: 503 });
  }
  const projectId = await readOptionalProjectId(request);
  const base = (options.platformInternalOrigin ?? 'https://platform.internal').replace(/\/+$/, '');
  const delegated = await platformBinding.fetch(new Request(`${base}/internal/platform/content/rebuild-manifests`, {
    method: 'POST',
    headers: { [INTERNAL_SECRET_HEADER]: secret, 'content-type': 'application/json' },
    body: JSON.stringify(projectId ? { projectId } : {}),
  }));
  const manifests = await delegated.json().catch(() => ({ ok: false, status: delegated.status })) as unknown;
  return Response.json({ ok: delegated.ok, applied, manifests }, { status: delegated.ok ? 200 : 502, headers: { 'cache-control': 'private, no-store' } });
}

async function handleOperatorPlatformMigrations(input: {
  readonly request: Request;
  readonly applied: Awaited<ReturnType<typeof applyRegistrySchema>>;
  readonly options: IApiOperatorOptions;
  readonly flags: {
    readonly rebuildManifests: boolean;
    readonly migrateScopes: boolean;
    readonly migrateContent: boolean;
    readonly migrateGrants: boolean;
    readonly migratePalettes: boolean;
    readonly migrateInternal: boolean;
    readonly projectSubdomain?: string;
  };
}): Promise<Response> {
  const { request, applied, options, flags } = input;
  const secret = options.internalSecret;
  let platformBinding: IServiceBinding | null = null;
  try {
    platformBinding = options.platformBinding();
  } catch {
    // fallback: unavailable platform binding reports INVALID_CONFIG cleanly
    platformBinding = null;
  }
  if (!platformBinding || !secret) {
    return Response.json({ ok: false, applied, error: { code: 'INVALID_CONFIG', message: 'Platform binding is not configured' } }, { status: 503 });
  }
  const scope = await readOptionalMigrationScope(request);
  const projectSubdomain = flags.projectSubdomain ?? scope.projectSubdomain;
  const base = (options.platformInternalOrigin ?? 'https://platform.internal').replace(/\/+$/, '');
  const delegated = await platformBinding.fetch(new Request(`${base}/internal/platform/operator/migrate`, {
    method: 'POST',
    headers: { [INTERNAL_SECRET_HEADER]: secret, 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(projectSubdomain ? { projectSubdomain } : {}),
      rebuildManifests: flags.rebuildManifests,
      migrateScopes: flags.migrateScopes,
      migrateContent: flags.migrateContent,
      migrateGrants: flags.migrateGrants,
      migratePalettes: flags.migratePalettes,
      migrateInternal: flags.migrateInternal,
    }),
  }));
  const result = await delegated.json().catch(() => ({ ok: false, status: delegated.status })) as Record<string, unknown> | null;
  return Response.json(
    { ok: delegated.ok, applied, ...(result && typeof result === 'object' ? result : {}) },
    { status: delegated.ok ? 200 : 502, headers: { 'cache-control': 'private, no-store' } },
  );
}

function isOperatorPath(pathname: string, method: string): boolean {
  return pathname === '/v1/operator/migrate' && (method === 'POST' || method === 'GET')
    || (pathname === '/v1/operator/reconcile' || pathname === '/v1/operator/system-pages' || pathname === '/v1/operator/gc') && method === 'POST';
}

async function forwardPlatformOperator(path: string, body: unknown, options: IApiOperatorOptions): Promise<Response> {
  const binding = options.platformBinding();
  if (!binding || !options.internalSecret) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const origin = (options.platformInternalOrigin ?? 'https://platform.internal').replace(/\/+$/, '');
  const response = await binding.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { [INTERNAL_SECRET_HEADER]: options.internalSecret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
  return new Response(response.body, {
    status: response.status, headers: { ...PRIVATE_NO_STORE.headers, 'content-type': 'application/json' },
  });
}

async function operatorReconcile(request: Request, rawDb: ISqlDatabase,
  options: Pick<IApiOperatorOptions, 'codeIo'> & { authorize: () => Promise<void> }): Promise<Response> {
  const body = await request.clone().json().catch(() => null) as { catalogueOperationId?: unknown } | null;
  if (body && Object.hasOwn(body, 'catalogueOperationId')) {
    if (typeof body.catalogueOperationId !== 'string') throw new IdentityError('INVALID_REQUEST');
    if (!options.codeIo) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const config = options.codeIo();
    return reconcileCatalogue(config, body.catalogueOperationId, { authorize: options.authorize, send: config.storeFetch });
  }
  const projectId = await readOptionalProjectId(request);
  const reconciler = new SqlResourceReconciler(rawDb);
  const scope = projectId ? { projectId } : {};
  const [abandonedCreations, settledServices, settledPreCatalogueOperations] = await Promise.all([
    reconciler.abandonStaleCreations(scope),
    reconciler.reconcileExpiredServiceAttempts(scope),
    reconciler.reconcileExpiredPreCatalogueOperations(scope),
  ]);
  return Response.json({
    ok: true, abandonedCreations, settledPreCatalogueOperations,
    settledServiceAttempts: settledServices.technicalAttempts, settledServiceOperations: settledServices.serviceOperations,
  }, PRIVATE_NO_STORE);
}

/** Authenticates portable cabinet operator endpoints against the current permission catalogue. */
export async function handleApiOperatorRoute(request: Request, options: IApiOperatorOptions): Promise<Response | null> {
  const url = new URL(request.url);
  if (!isOperatorPath(url.pathname, request.method)) return null;
  const target = options.target();
  if (!target) {
    return Response.json({ ok: false, error: { code: 'INVALID_CONFIG', message: 'Primary registry migration is not configured' } }, { status: 503 });
  }
  const identity = options.createIdentity(request, target.projectsDomain);
  const authorize = () => authorizeOperator(request, identity, target);
  await authorize();
  if (url.pathname === '/v1/operator/system-pages') return forwardPlatformOperator('/internal/platform/operator/system-pages', systemPageCommand(await request.json().catch(() => null)), options);
  if (url.pathname === '/v1/operator/gc') return operatorGcApi(request, options.codeIo,
    (body) => forwardPlatformOperator('/internal/platform/operator/gc', body, options));
  const stub = target.open();
  const rawDb = databaseOf(stub);
  if (url.pathname === '/v1/operator/reconcile') return operatorReconcile(request, rawDb, { codeIo: options.codeIo, authorize });
  if (request.method === 'GET') return handleOperatorInspect(rawDb);
  const applied = await applyRegistrySchema(stub);
  const flags = {
    rebuildManifests: url.searchParams.get('rebuildManifests') === '1',
    migrateScopes: url.searchParams.get('migrateScopes') === '1',
    migrateContent: url.searchParams.get('migrateContent') === '1',
    migrateGrants: url.searchParams.get('migrateGrants') === '1',
    migratePalettes: url.searchParams.get('migratePalettes') === '1',
    migrateInternal: url.searchParams.get('migrateInternal') === '1',
    projectSubdomain: url.searchParams.get('project')?.trim() || undefined,
  };
  if (flags.migrateScopes || flags.migrateContent || flags.migrateGrants || flags.migratePalettes || flags.migrateInternal) {
    return handleOperatorPlatformMigrations({ request, applied, options, flags });
  }
  if (flags.rebuildManifests) return handleOperatorManifestRebuild(request, applied, options);
  const recorded = await rawDb.prepare('SELECT name FROM _mosetta_migrations ORDER BY name').all<{ name: string }>();
  return Response.json({ ok: true, applied, recordedMigrations: recorded.results.map((row) => row.name) }, PRIVATE_NO_STORE);
}

function resolveApiReady(readyOf: () => IPortableApiReady): IPortableApiReady | Response {
  try {
    return readyOf();
  } catch (caught) {
    if (caught instanceof ProjectConfigError || caught instanceof ApiConfigError) {
      return new Response(`mosetta API: ${caught.message}`, { status: 500 });
    }
    throw caught;
  }
}

async function handleApiPreAuthRoute(clean: Request, options: IApiGatewayOptions): Promise<Response | null> {
  const discovery = options.identityDiscovery(clean);
  if (discovery) return discovery;
  if (new URL(clean.url).pathname === '/v1/internal/source-map') {
    const ready = resolveApiReady(options.readyOf);
    if (ready instanceof Response) return ready;
    return handleApiSourceMap(clean, ready.codeIo(), options.env.SOURCE_MAP_TOKEN);
  }
  return handleApiOperatorRoute(clean, {
    target: options.migrationTarget,
    createIdentity: options.createIdentity,
    internalSecret: apiInternalSecretOf(options.env),
    platformBinding: () => options.readyOf().sites?.platform ?? null,
    codeIo: () => options.readyOf().codeIo(),
    platformInternalOrigin: options.env.PLATFORM_ORIGIN?.trim() || 'https://platform.internal',
  });
}

/** Portable top-level API gateway handler (internal secret bypass, IP allow-list, discovery, operator routes, MCP, serveApi). */
export async function serveApiGateway(request: Request, options: IApiGatewayOptions): Promise<Response> {
  const internal = new InternalSecretGuard(apiInternalSecretOf(options.env)).matches(request);
  const clean = stripInternalHeaders(request);
  const closed = !internal && closedTo(clean, projectAddressListOf(options.env), options.clientIp);
  if (closed) return closed;
  try {
    if (new URL(clean.url).pathname === PURGE_CODE_PATH) {
      if (!internal || clean.method !== 'POST') return new Response(null, { status: 403 });
      await purgeRetiredCode(options.readyOf().codeIo(), await readOptionalProjectId(clean) ?? '');
      return new Response(null, { status: 204 });
    }
    const preAuth = await handleApiPreAuthRoute(clean, options);
    if (preAuth) return preAuth;
    const ready = resolveApiReady(options.readyOf);
    if (ready instanceof Response) return ready;
    const identity = options.createIdentity(clean, ready.sites?.projectsDomain);
    if (new URL(clean.url).pathname === (options.mcpPath ?? '/mcp') && options.serveMcp) {
      return await options.serveMcp(clean, ready, identity, options.ctx);
    }
    return await serveApi(clean, createApiHost(ready, options.ctx, identity, {
      clientIp: options.clientIp,
      clientIpHeader: options.clientIpHeader,
      scheme: options.scheme,
    }));
  } catch (error) {
    const failed = apiIdentityFailure(error, clean);
    if (failed) return failed;
    throw error;
  }
}
