import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import type { IProjectMutationAccess } from '@mosetta/identity';
import { SqlContentManifest, SqlIdentitySessions, SqlResourceReadGuard } from '@mosetta/tenancy';
import { tileHostOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IResourceReadInvocationProps } from '../bridges/internalProps';
import type { IPermissionCatalogueSnapshot, ProjectPermissionCatalogues } from '../permissions/projectPermissions';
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

// Scheduling metadata only. No credential, Promise, RPC, callback or I/O handle is retained across requests.
const readLanes = new Map<string, IReadLane>();
// Short-lived serializable invocation snapshots (no Promises or DB/RPC handles); bounded by credential & TTL expiry.
const invocationWindows = new Map<string, IResolvedInvocationWindow>();

function invocationScopedPermissions(permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>): Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'> {
  const kept = new Map<string, IPermissionCatalogueSnapshot>();
  return {
    read: (providers, disabled = []) => permissions.read(providers, disabled),
    async snapshot(providers, disabled = [], fresh = false) {
      const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
      const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
      const now = Date.now();
      const held = kept.get(key);
      const reuseUntil = held
        ? (held.expiresAtMs === null ? held.checkedAtMs + SNAPSHOT_REUSE_MAX_MS : Math.min(held.expiresAtMs, held.checkedAtMs + SNAPSHOT_REUSE_MAX_MS))
        : 0;
      if (held && now >= held.checkedAtMs && now < reuseUntil) {
        return { entries: held.entries.map((entry) => ({ ...entry })), checkedAtMs: held.checkedAtMs, expiresAtMs: held.expiresAtMs };
      }
      const loaded = await permissions.snapshot(providers, disabled, fresh);
      kept.set(key, { entries: loaded.entries.map((entry) => ({ ...entry })), checkedAtMs: loaded.checkedAtMs, expiresAtMs: loaded.expiresAtMs });
      return loaded;
    },
  };
}

export async function captureResourceRead(config: IRootResourceRuntimeConfig, projectId: string, originalPass: string): Promise<IResourceReadInvocationProps> {
  const runtime = await rootResourceRuntime(config, projectId, originalPass);
  const proof = await config.verifier.verify(originalPass);
  const original = await runtime.current.readForMutation(proof, projectId);
  return { projectId, originalPass, original, invocationId: crypto.randomUUID(), credentialExpiresAtMs: proof.expiresAt * 1000 };
}

async function resolveInvocationWindow(
  config: IRootResourceRuntimeConfig,
  props: IResourceReadInvocationProps,
): Promise<IResolvedInvocationWindow> {
  const now = Date.now();
  for (const [id, window] of invocationWindows) {
    if (window.expiresAtMs <= now) invocationWindows.delete(id);
  }
  const originalDigest = JSON.stringify([props.projectId, props.original.catalogue, props.original.current]);
  const cached = invocationWindows.get(props.invocationId);
  if (cached && cached.expiresAtMs > now && cached.originalDigest === originalDigest) {
    return cached;
  }
  const scopedConfig = { ...config, permissions: invocationScopedPermissions(config.permissions) };
  const runtime = await rootResourceRuntime(scopedConfig, props.projectId, props.originalPass);
  if (runtime.source.sourceKey !== props.original.catalogue.sourceKey
    || runtime.source.sourceGeneration !== props.original.catalogue.sourceGeneration) throw new IdentityError('IDENTITY_UNAVAILABLE');
  // Each new native operation obtains a fresh decision; an in-flight lease never renews its TTL.
  // Keep the invocation's original credential, source and effective ceiling across later reads.
  const proof = await config.verifier.verify(props.originalPass);
  const fresh = await runtime.current.readForMutation(proof, props.projectId);
  const identity = (one: IProjectMutationAccess) => ({ projectId: one.current.projectId, personId: one.current.personId,
    sessionId: one.current.sessionId, tokenId: one.current.tokenId, audience: one.current.audience, kind: one.current.kind,
    grantId: one.current.grantId });
  if (JSON.stringify(identity(fresh)) !== JSON.stringify(identity(props.original))) throw new IdentityError('INVALID_PASS');
  if (JSON.stringify(fresh.catalogue) !== JSON.stringify(props.original.catalogue)
    || fresh.current.accessRevision !== props.original.current.accessRevision
    || JSON.stringify(fresh.current.may) !== JSON.stringify(props.original.current.may)
    || JSON.stringify(fresh.current.scopeIds) !== JSON.stringify(props.original.current.scopeIds)) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const verifiedAt = Date.now();
  const ttlRemaining = Math.min(props.credentialExpiresAtMs, fresh.current.expiresAtMs, fresh.sourceExpiresAtMs) - verifiedAt;
  const expiresAtMs = fresh.current.cacheable && ttlRemaining > 0
    ? verifiedAt + Math.min(SNAPSHOT_REUSE_MAX_MS, Math.floor(ttlRemaining / 2))
    : 0;
  const resolved: IResolvedInvocationWindow = { fresh, providers: runtime.providers, originalDigest, expiresAtMs };
  if (fresh.current.cacheable && expiresAtMs > verifiedAt) {
    if (invocationWindows.size >= MAX_INVOCATION_SNAPSHOTS) {
      invocationWindows.delete(invocationWindows.keys().next().value!);
    }
    invocationWindows.set(props.invocationId, resolved);
  }
  return resolved;
}

/** Admission precedes every fresh source/current read. This operation's lease is never renewed. */
async function resourceReadWithinWindow(config: IRootResourceRuntimeConfig, props: IResourceReadInvocationProps,
  request: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (request.method !== 'POST' || new URL(request.url).search || Number(request.headers.get('content-length') ?? 0) > 16_384) throw new IdentityError('INVALID_REQUEST');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 16_384) throw new IdentityError('INVALID_REQUEST');
  let input: { providerKey?: unknown; key?: unknown; etag?: unknown; prefix?: unknown };
  try {
    input = JSON.parse(text) as typeof input;
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  const path = new URL(request.url).pathname;
  const fields = path === '/get' ? ['providerKey', 'key', 'etag'] : path === '/list' ? ['providerKey', 'prefix'] : [];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !fields.length || Object.keys(input).some((key) => !fields.includes(key))
    || typeof input.providerKey !== 'string') throw new IdentityError('INVALID_REQUEST');
  const resolved = await resolveInvocationWindow(config, props);
  const sessions = new SqlIdentitySessions(config.database);
  const primary = new SqlResourceReadGuard(config.database);
  const current = {
    readForMutation: async (proof: Parameters<FixedCredentialStoreReadAuthority['read']> extends never ? never : Awaited<ReturnType<IRootResourceRuntimeConfig['verifier']['verify']>>, projectId: string) => (await rootResourceRuntime(config, props.projectId, props.originalPass)).current.readForMutation(proof, projectId),
  };
  const authority = await FixedCredentialStoreReadAuthority.resume(props.projectId, props.originalPass, config.verifier, current, primary, resolved.fresh, new CurrentIdentity(sessions, sessions));
  const provider = resolved.providers.find((one) => one.store === 'content' && tileHostOf(one) === input.providerKey);
  if (!provider) throw new IdentityError('FORBIDDEN');
  const capability = new ResourceStoreCapability({ provider, mode: 'read' }, authority, primary, fetchImpl, new SqlContentManifest(config.database));
  if (path === '/get') {
    if (typeof input.key !== 'string' || input.etag !== null && typeof input.etag !== 'string') throw new IdentityError('INVALID_REQUEST');
    return capability.conditionalGet(input.key, input.etag);
  }
  if (typeof input.prefix !== 'string') throw new IdentityError('INVALID_REQUEST');
  return Response.json(await capability.list(input.prefix));
}

/** The only wire protocol is read/list. Provider selectors are resolved against this primary source. */
export async function resourceReadFetch(config: IRootResourceRuntimeConfig, props: IResourceReadInvocationProps,
  request: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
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
    return await resourceReadWithinWindow(config, props, request, fetchImpl);
  } finally {
    if (admitted) lane.active--;
    else lane.queued--;
    if (!lane.active && !lane.queued && readLanes.get(props.invocationId) === lane) readLanes.delete(props.invocationId);
  }
}
