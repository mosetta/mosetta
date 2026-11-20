import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import type { IProjectMutationAccess } from '@mosetta/identity';
import { SqlResourceReadGuard } from '@mosetta/tenancy';
import { tileHostOf } from '@mosetta/stores';
import type { IResourceReadInvocationProps } from '../bridges/internalProps';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';
import { FixedCredentialStoreReadAuthority, ResourceStoreCapability } from './resourceStore';

export type { IResourceReadInvocationProps };

// Scheduling metadata only. No credential, authority decision, RPC, callback or I/O handle is retained.
const readLanes = new Map<string, { active: number; next: number; tickets: number[]; expiresAtMs: number }>();

export async function captureResourceRead(config: IRootResourceRuntimeConfig, projectId: string, originalPass: string): Promise<IResourceReadInvocationProps> {
  const runtime = await rootResourceRuntime(config, projectId, originalPass);
  const proof = await config.verifier.verify(originalPass);
  const original = await runtime.current.readForMutation(proof, projectId);
  return { projectId, originalPass, original, invocationId: crypto.randomUUID(), credentialExpiresAtMs: proof.expiresAt * 1000 };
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
  const runtime = await rootResourceRuntime(config, props.projectId, props.originalPass);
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
  const primary = new SqlResourceReadGuard(config.database);
  const authority = await FixedCredentialStoreReadAuthority.resume(props.projectId, props.originalPass, config.verifier, runtime.current, primary, fresh, new CurrentIdentity(runtime.sessions, runtime.sessions));
  const provider = runtime.providers.find((one) => one.store === 'content' && tileHostOf(one) === input.providerKey);
  if (!provider) throw new IdentityError('FORBIDDEN');
  const capability = new ResourceStoreCapability({ provider, mode: 'read' }, authority, primary, fetchImpl);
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
  for (const [id, lane] of readLanes) if (lane.expiresAtMs <= now) readLanes.delete(id);
  if (props.credentialExpiresAtMs <= now) throw new IdentityError('INVALID_PASS');
  let lane = readLanes.get(props.invocationId);
  if (!lane) {
    if (readLanes.size >= 128) throw new IdentityError('IDENTITY_UNAVAILABLE');
    lane = { active: 0, next: 0, tickets: [], expiresAtMs: props.credentialExpiresAtMs };
    readLanes.set(props.invocationId, lane);
  }
  if (lane.expiresAtMs !== props.credentialExpiresAtMs || lane.tickets.length >= 256) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const ticket = lane.next++; lane.tickets.push(ticket);
  let admitted = false;
  try {
    while (true) {
      if (props.credentialExpiresAtMs <= Date.now()) throw new IdentityError('INVALID_PASS');
      if (lane.tickets[0] === ticket && lane.active < 2) {
        lane.tickets.shift(); lane.active++; admitted = true; break;
      }
      // Every queued invocation owns its timer; another request never resolves its promise.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    return await resourceReadWithinWindow(config, props, request, fetchImpl);
  } finally {
    if (admitted) lane.active--;
    else lane.tickets = lane.tickets.filter((one) => one !== ticket);
    if (!lane.active && !lane.tickets.length && readLanes.get(props.invocationId) === lane) readLanes.delete(props.invocationId);
  }
}
