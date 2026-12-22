import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import type { IProjectMutationAccess } from '@mosetta/identity';
import { SqlContentManifest, SqlIdentitySessions, SqlResourceReadGuard } from '@mosetta/tenancy';
import { tileHostOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { listTraceOf, readAdmissionTimer, withReadTimings } from './resourceReadTiming';
import type { IListTrace, IResourceReadInvocationProps } from '../bridges/internalProps';
import { requestScopedPermissions } from './content/contentRuntime';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';
import { FixedCredentialStoreReadAuthority, ResourceStoreCapability } from './resourceStore';

export type { IResourceReadInvocationProps };

const MAX_CONCURRENT_READS = 8;
const MAX_QUEUED_READS = 256;
const MAX_ACTIVE_LANES = 128;
const MAX_INVOCATION_SNAPSHOTS = 64;
const SNAPSHOT_REUSE_MAX_MS = 2_000;
const READ_LANE_POLL_MS = 5;

interface IResolvedInvocationWindow {
  readonly fresh: IProjectMutationAccess;
  readonly providers: readonly IStoreConnector[];
  readonly originalDigest: string;
  readonly expiresAtMs: number;
}

interface IReadLane {
  active: number;
  queued: number;
  readonly expiresAtMs: number;
}

interface IParsedResourceReadInput {
  readonly path: '/get' | '/list';
  readonly providerKey: string;
  readonly key?: string;
  readonly etag?: string | null;
  readonly prefix?: string;
}

const readLanes = new Map<string, IReadLane>();
const invocationWindows = new Map<string, IResolvedInvocationWindow>();

// A capture and a later read always have independent lifetimes, even on hosts with a connection lease.
function readScope<T>(
  ...args: [
    config: IRootResourceRuntimeConfig,
    context: { readonly projectId: string; readonly listTrace?: IListTrace },
    stage: 'bind' | 'read',
    run: (config: IRootResourceRuntimeConfig) => Promise<T>,
    signal?: AbortSignal,
  ]
): Promise<T> {
  const [{ withReadDatabase, ...config }, context, stage, run, signal] = args;
  if (!withReadDatabase) return withReadTimings(config, context, stage, run);
  const admitted = readAdmissionTimer(config, context, stage);
  return withReadDatabase(database => {
    const connection = database === config.database ? 'independent' : 'leased';
    admitted?.(connection);
    const primaryReadLease = config.primaryReadLease && connection === 'leased';
    return withReadTimings({ ...config, database, primaryReadLease }, context, stage, run, connection);
  }, signal).finally(() => admitted?.('rejected'));
}

export async function captureResourceRead(
  ...args: [config: IRootResourceRuntimeConfig, projectId: string, originalPass: string, trace?: IListTrace]
): Promise<IResourceReadInvocationProps> {
  const [config, projectId, originalPass, trace] = args;
  const listTrace = listTraceOf(trace);
  return readScope(config, { projectId, listTrace }, 'bind', async (scoped) => {
    const runtime = await rootResourceRuntime(scoped, projectId, originalPass);
    const proof = await scoped.verifier.verify(originalPass);
    const original = await runtime.current.readForMutation(proof, projectId);
    return { projectId, originalPass, original, invocationId: crypto.randomUUID(), credentialExpiresAtMs: proof.expiresAt * 1000,
      ...(listTrace ? { listTrace } : {}) };
  });
}

function assertFreshWindowMatches(fresh: IProjectMutationAccess, original: IProjectMutationAccess): void {
  const identityOf = (one: IProjectMutationAccess): Record<string, unknown> => ({
    projectId: one.current.projectId, personId: one.current.personId, sessionId: one.current.sessionId,
    tokenId: one.current.tokenId, audience: one.current.audience, kind: one.current.kind, grantId: one.current.grantId,
  });
  if (JSON.stringify(identityOf(fresh)) !== JSON.stringify(identityOf(original))) throw new IdentityError('INVALID_PASS');
  if (JSON.stringify(fresh.catalogue) !== JSON.stringify(original.catalogue)
    || fresh.current.accessRevision !== original.current.accessRevision
    || JSON.stringify(fresh.current.may) !== JSON.stringify(original.current.may)
    || JSON.stringify(fresh.current.scopeIds) !== JSON.stringify(original.current.scopeIds)) {
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

async function resolveInvocationWindow(
  config: IRootResourceRuntimeConfig,
  props: IResourceReadInvocationProps,
): Promise<IResolvedInvocationWindow> {
  const now = Date.now();
  for (const [id, window] of invocationWindows) if (window.expiresAtMs <= now) invocationWindows.delete(id);
  const originalDigest = JSON.stringify([props.projectId, props.original.catalogue, props.original.current]);
  const cached = invocationWindows.get(props.invocationId);
  if (cached && cached.expiresAtMs > now && cached.originalDigest === originalDigest) return cached;

  const scopedConfig = { ...config, permissions: requestScopedPermissions(config.permissions) };
  const runtime = await rootResourceRuntime(scopedConfig, props.projectId, props.originalPass);
  if (runtime.source.sourceKey !== props.original.catalogue.sourceKey
    || runtime.source.sourceGeneration !== props.original.catalogue.sourceGeneration) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const proof = await config.verifier.verify(props.originalPass);
  const fresh = await runtime.current.readForMutation(proof, props.projectId);
  assertFreshWindowMatches(fresh, props.original);

  const verifiedAt = Date.now();
  const ttlRemaining = Math.min(props.credentialExpiresAtMs, fresh.current.expiresAtMs, fresh.sourceExpiresAtMs) - verifiedAt;
  const expiresAtMs = fresh.current.cacheable && ttlRemaining > 0
    ? verifiedAt + Math.min(SNAPSHOT_REUSE_MAX_MS, Math.floor(ttlRemaining / 2))
    : 0;
  const resolved: IResolvedInvocationWindow = { fresh, providers: runtime.providers, originalDigest, expiresAtMs };
  if (fresh.current.cacheable && expiresAtMs > verifiedAt) {
    if (invocationWindows.size >= MAX_INVOCATION_SNAPSHOTS) invocationWindows.delete(invocationWindows.keys().next().value!);
    invocationWindows.set(props.invocationId, resolved);
  }
  return resolved;
}

async function readJsonPayload(request: Request): Promise<{ readonly path: string; readonly input: Record<string, unknown> }> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.search || Number(request.headers.get('content-length') ?? 0) > 16_384) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 16_384) throw new IdentityError('INVALID_REQUEST');
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IdentityError('INVALID_REQUEST');
  return { path: url.pathname, input: input as Record<string, unknown> };
}

async function parseResourceReadRequest(request: Request): Promise<IParsedResourceReadInput> {
  const { path, input } = await readJsonPayload(request);
  const fields = path === '/get' ? ['providerKey', 'key', 'etag'] : path === '/list' ? ['providerKey', 'prefix'] : [];
  if (!fields.length || Object.keys(input).some((key) => !fields.includes(key)) || typeof input.providerKey !== 'string') {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (path === '/get') {
    if (typeof input.key !== 'string' || (input.etag !== null && typeof input.etag !== 'string')) throw new IdentityError('INVALID_REQUEST');
    return { path: '/get', providerKey: input.providerKey, key: input.key, etag: input.etag };
  }
  if (typeof input.prefix !== 'string') throw new IdentityError('INVALID_REQUEST');
  return { path: '/list', providerKey: input.providerKey, prefix: input.prefix };
}

async function resourceReadWithinWindow(options: {
  readonly config: IRootResourceRuntimeConfig;
  readonly props: IResourceReadInvocationProps;
  readonly request: Request;
  readonly fetchImpl: typeof fetch;
}): Promise<Response> {
  const { config, props, request, fetchImpl } = options;
  const parsed = await parseResourceReadRequest(request);
  const resolved = await resolveInvocationWindow(config, props);
  const sessions = new SqlIdentitySessions(config.database);
  const primary = new SqlResourceReadGuard(config.database);
  const current = {
    readForMutation: async (proof: Awaited<ReturnType<IRootResourceRuntimeConfig['verifier']['verify']>>, projectId: string) => (
      (await rootResourceRuntime(config, props.projectId, props.originalPass)).current.readForMutation(proof, projectId)
    ),
  };
  const authority = await FixedCredentialStoreReadAuthority.resume(props.projectId, props.originalPass, config.verifier, current, primary, resolved.fresh, new CurrentIdentity(sessions, sessions));
  const provider = resolved.providers.find((one) => one.store === 'content' && tileHostOf(one) === parsed.providerKey);
  if (!provider) throw new IdentityError('FORBIDDEN');
  const capability = new ResourceStoreCapability({ provider, mode: 'read' }, authority, primary, fetchImpl, new SqlContentManifest(config.database));
  if (parsed.path === '/get') return capability.conditionalGet(parsed.key!, parsed.etag!);
  return Response.json(await capability.list(parsed.prefix!));
}

function openReadLane(props: IResourceReadInvocationProps): IReadLane {
  const now = Date.now();
  if (!/^[a-f0-9-]{36}$/.test(props.invocationId) || !Number.isSafeInteger(props.credentialExpiresAtMs)) throw new IdentityError('INVALID_REQUEST');
  for (const [id, lane] of readLanes) if (lane.expiresAtMs <= now && !lane.active && !lane.queued) readLanes.delete(id);
  if (props.credentialExpiresAtMs <= now) throw new IdentityError('INVALID_PASS');
  let lane = readLanes.get(props.invocationId);
  if (!lane) {
    if (readLanes.size >= MAX_ACTIVE_LANES) throw new IdentityError('IDENTITY_UNAVAILABLE');
    lane = { active: 0, queued: 0, expiresAtMs: props.credentialExpiresAtMs };
    readLanes.set(props.invocationId, lane);
  }
  if (lane.expiresAtMs !== props.credentialExpiresAtMs || lane.queued >= MAX_QUEUED_READS) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return lane;
}

/** The only wire protocol is read/list. Provider selectors are resolved against this primary source. */
export async function resourceReadFetch(
  ...args: [config: IRootResourceRuntimeConfig, props: IResourceReadInvocationProps, request: Request, fetchImpl?: typeof fetch]
): Promise<Response> {
  const [config, props, request, fetchImpl = fetch] = args;
  const lane = openReadLane(props);
  lane.queued++;
  let admitted = false;
  try {
    while (lane.active >= MAX_CONCURRENT_READS) {
      if (props.credentialExpiresAtMs <= Date.now()) throw new IdentityError('INVALID_PASS');
      await new Promise<void>((resolve) => setTimeout(resolve, READ_LANE_POLL_MS));
    }
    if (props.credentialExpiresAtMs <= Date.now()) throw new IdentityError('INVALID_PASS');
    lane.queued--;
    lane.active++;
    admitted = true;
    return await readScope(config, props, 'read', (scoped) => resourceReadWithinWindow({ config: scoped, props, request, fetchImpl }), request.signal);
  } finally {
    if (admitted) lane.active--;
    else lane.queued--;
    if (!lane.active && !lane.queued && readLanes.get(props.invocationId) === lane) readLanes.delete(props.invocationId);
  }
}
