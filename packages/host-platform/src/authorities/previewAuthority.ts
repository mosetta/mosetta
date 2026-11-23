import { CurrentIdentity, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { SqlContentManifest, SqlPreviewReads, SqlProjectResourceCatalogues, SqlResourceReadGuard } from '@mosetta/tenancy';
import type { IPrimaryPreviewTarget } from '@mosetta/tenancy';
import { StoreCapabilityCore } from '@mosetta/stores';
import { parsePreviewToken, previewDocPath } from '@mosetta/server/previewToken';
import { isPreviewResourceGrant } from '@mosetta/server/previewGrant';
import type { IPreviewResourceGrant } from '@mosetta/server/previewGrant';
import { signToken, verifyToken } from '../tokens/tokens';
import type { IPreviewClaims, IPreviewInvocationProps } from '../bridges/internalProps';
import { captureResourceRead } from './resourceReadRuntime';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';
import { FixedCredentialStoreReadAuthority } from './resourceStore';
import { logTelemetry } from '../platform/telemetry';

export type { IPreviewInvocationProps };
export interface IRootPreviewReadConfig extends Pick<IRootResourceRuntimeConfig, 'database' | 'providers'> { readonly ticketKey: string }
export interface IRootPreviewConfig extends IRootResourceRuntimeConfig, IRootPreviewReadConfig { }

const targetOf = ({ resourceId, incarnation, accessVersion }: Pick<IPrimaryPreviewTarget, 'resourceId' | 'incarnation' | 'accessVersion'>) => ({ resourceId, incarnation, accessVersion });

function checkpoint(expiresAtMs: number, stage: string, claims?: Pick<IPreviewClaims, 'projectId' | 'kind' | 'lookupKey'>): void {
  if (expiresAtMs <= Date.now()) {
    logTelemetry('warn', 'preview.refused', { stage, reason: 'expired', ...(claims ? { projectId: claims.projectId, kind: claims.kind, lookupKey: claims.lookupKey } : {}) });
    throw new IdentityError('FORBIDDEN');
  }
}

async function confirm(config: IRootPreviewReadConfig, claims: IPreviewClaims, stage: string): Promise<void> {
  checkpoint(claims.expiresAtMs, stage, claims);
  const allowed = await new SqlPreviewReads(config.database).confirm(claims);
  checkpoint(claims.expiresAtMs, stage, claims);
  if (!allowed) {
    logTelemetry('warn', 'preview.refused', { stage, reason: 'confirm_failed', projectId: claims.projectId, kind: claims.kind, lookupKey: claims.lookupKey, resourceId: claims.resourceId });
    throw new IdentityError('FORBIDDEN');
  }
}

/** Explicit read transfer. The actual original human credential authorizes the saved primary scope. */
export async function issuePreview(
  config: IRootPreviewConfig,
  projectId: string,
  originalPass: string,
  previewToken: string,
  expiresAtMs: number,
): Promise<IPreviewResourceGrant> {
  const target = parsePreviewToken(previewToken);
  if (!config.ticketKey) throw new IdentityError('INVALID_CONFIG');
  if (!target || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 7 * 86400000) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const bound = await captureResourceRead(config, projectId, originalPass);
  const runtime = await rootResourceRuntime(config, projectId, originalPass);
  const primary = new SqlResourceReadGuard(config.database);
  const authority = await FixedCredentialStoreReadAuthority.resume(
    projectId,
    originalPass,
    config.verifier,
    runtime.current,
    primary,
    bound.original,
    new CurrentIdentity(runtime.sessions, runtime.sessions),
  );
  const held = await primary.lookup(projectId, target.kind, `${target.kind}/${target.page}`);
  if (!held) {
    logTelemetry('warn', 'preview.refused', { stage: 'issue', reason: 'ownership_not_found', projectId, kind: target.kind, lookupKey: `${target.kind}/${target.page}` });
    throw new IdentityError('FORBIDDEN');
  }
  const lease = await authority.read(held);
  const claims: IPreviewClaims = {
    type: 'mosetta.resource-preview.v1',
    nonce: crypto.randomUUID(),
    projectId,
    previewToken,
    ...targetOf(held),
    kind: target.kind,
    lookupKey: held.lookupKey,
    sourceKey: bound.original.catalogue.sourceKey,
    sourceGeneration: bound.original.catalogue.sourceGeneration,
    expiresAtMs,
  };
  const proof = await signToken(claims as unknown as Record<string, unknown>, config.ticketKey);
  // Signing cannot extend an expired original positive/source/pass window or overlook a move.
  await lease.confirm();
  lease.checkpoint();
  return { target: targetOf(held), proof };
}

/** A private native binding still verifies Root's own MAC: a host-supplied tuple is not proof. */
export async function openPreview(
  config: IRootPreviewReadConfig,
  projectId: string,
  previewToken: string,
  value: IPreviewResourceGrant,
): Promise<{ props: IPreviewInvocationProps; isolationKey: string }> {
  if (!config.ticketKey) throw new IdentityError('INVALID_CONFIG');
  if (!isPreviewResourceGrant(value)) {
    logTelemetry('warn', 'preview.refused', { stage: 'open', reason: 'invalid_grant', projectId });
    throw new IdentityError('FORBIDDEN');
  }
  const parsed = await verifyToken(value.proof, config.ticketKey);
  const target = parsePreviewToken(previewToken);
  if (!parsed || !target || parsed.type !== 'mosetta.resource-preview.v1' || parsed.projectId !== projectId || parsed.previewToken !== previewToken
    || parsed.kind !== target.kind || parsed.lookupKey !== `${target.kind}/${target.page}` || typeof parsed.nonce !== 'string'
    || !Number.isSafeInteger(parsed.expiresAtMs) || !Number.isSafeInteger(parsed.sourceGeneration) || (parsed.sourceGeneration as number) < 1
    || typeof parsed.sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.sourceKey)
    || !Object.entries(value.target).every(([key, val]) => parsed[key] === val)) {
    logTelemetry('warn', 'preview.refused', { stage: 'open', reason: 'claims_mismatch', projectId, kind: target?.kind ?? null });
    throw new IdentityError('FORBIDDEN');
  }
  const claims = parsed as unknown as IPreviewClaims;
  await confirm(config, claims, 'open');
  return { props: { claims }, isolationKey: await ProjectCataloguePolicy.hash(value.proof) };
}

/** Fetch-only private document door over SqlContentManifest + immutable R2 blobs. */
export async function previewFetch(
  config: IRootPreviewReadConfig,
  props: IPreviewInvocationProps,
  request: Request,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const { claims } = props;
  const selected = parsePreviewToken(claims.previewToken);
  if (!selected || request.method !== 'POST' || new URL(request.url).search) throw new IdentityError('INVALID_REQUEST');
  const text = await request.text();
  if (text.length > 16_384) throw new IdentityError('INVALID_REQUEST');
  let input: { key?: unknown; etag?: unknown; prefix?: unknown; providerKey?: unknown };
  try {
    input = JSON.parse(text) as typeof input;
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  const path = new URL(request.url).pathname;
  const key = previewDocPath(selected);
  const fields = path === '/get' ? ['key', 'etag', 'providerKey'] : path === '/list' ? ['prefix', 'providerKey'] : [];
  if (!input || typeof input !== 'object' || Array.isArray(input) || !fields.length || Object.keys(input).some((name) => !fields.includes(name))
    || (path === '/get' && (input.key !== key || (input.etag !== null && typeof input.etag !== 'string')))
    || (path === '/list' && (typeof input.prefix !== 'string' || !key.startsWith(input.prefix)))) {
    throw new IdentityError('FORBIDDEN');
  }
  const source = await new SqlProjectResourceCatalogues(config.database).source(claims.projectId);
  if (source.sourceKey !== claims.sourceKey || source.sourceGeneration !== claims.sourceGeneration || source.project.status !== 'active') {
    logTelemetry('warn', 'preview.refused', { stage: 'fetch', reason: 'source_mismatch', projectId: claims.projectId, kind: claims.kind, lookupKey: claims.lookupKey });
    throw new IdentityError('FORBIDDEN');
  }
  const provider = config.providers(source.project).find((one) => one.store === 'content');
  if (!provider) {
    logTelemetry('error', 'preview.refused', { stage: 'fetch', reason: 'no_content_provider', projectId: claims.projectId, kind: claims.kind, lookupKey: claims.lookupKey });
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  await confirm(config, claims, 'fetch_before_store');
  const manifests = new SqlContentManifest(config.database);
  const entity = await manifests.readEntityById(claims.projectId, claims.resourceId);
  if (!entity || entity.deleted || entity.ownership.state !== 'live'
    || entity.ownership.incarnation !== claims.incarnation
    || entity.ownership.accessVersion !== claims.accessVersion
    || entity.kind !== selected.kind || entity.name !== selected.page) {
    throw new IdentityError('FORBIDDEN');
  }
  const blobKey = selected.rev !== undefined
    ? entity.versions.find((version) => version.rev === selected.rev)?.blobKey ?? null
    : entity.drafts.find((draft) => draft.draftId === selected.draftId)?.blobKey ?? null;
  if (!blobKey) {
    return path === '/list' ? Response.json([]) : new Response(null, { status: 404 });
  }

  const raw = new StoreCapabilityCore({ provider, mode: 'read' }, async (url, init) => {
    await confirm(config, claims, 'fetch_send');
    checkpoint(claims.expiresAtMs, 'fetch_send', claims);
    return fetchImpl(url, init);
  });
  const response = path === '/get' ? await raw.conditionalGet(blobKey, input.etag as string | null) : await raw.get(blobKey);
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      chunks.push(next.value);
    }
  }
  await confirm(config, claims, 'fetch_after_read');
  checkpoint(claims.expiresAtMs, 'fetch_after_read', claims);
  if (path === '/list') {
    return Response.json(response.ok ? [{ key, etag: response.headers.get('etag') ?? '', size, target: targetOf(claims) }] : []);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const headers = new Headers(response.headers);
  headers.set('x-mosetta-resource-target', JSON.stringify(targetOf(claims)).replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`));
  return new Response(reader ? bytes : null, { status: response.status, headers });
}
