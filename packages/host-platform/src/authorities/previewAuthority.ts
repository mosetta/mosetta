import { unitOf } from '@mosetta/content/units';
import { IdentityError, ProjectCataloguePolicy, CurrentIdentity } from '@mosetta/identity';
import { SqlContentManifest, SqlPreviewReads, SqlProjectResourceCatalogues, SqlResourceReadGuard } from '@mosetta/tenancy';
import type { IPrimaryPreviewTarget } from '@mosetta/tenancy';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { parsePreviewToken, previewDocPath } from '@mosetta/server/previewToken';
import { isPreviewResourceGrant } from '@mosetta/server/previewGrant';
import type { IPreviewResourceGrant } from '@mosetta/server/previewGrant';
import { signToken, verifyToken } from '../tokens/tokens';
import type { IPreviewClaims, IPreviewInvocationProps } from '../bridges/internalProps';
import { captureResourceRead } from './resourceReadRuntime';
import { rootResourceRuntime } from './resourceRuntime';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';
import { FixedCredentialStoreReadAuthority, readBoundedResponseBody } from './resourceReadAuthority';
import { logTelemetry } from '../platform/telemetry';

export type { IPreviewInvocationProps };
export interface IRootPreviewReadConfig extends Pick<IRootResourceRuntimeConfig, 'database' | 'providers'> {
  readonly ticketKey: string;
  readonly secrets?: ProjectSecrets | null;
}
export interface IRootPreviewConfig extends IRootResourceRuntimeConfig, IRootPreviewReadConfig {}

const targetOf = ({ resourceId, incarnation, accessVersion }: Pick<IPrimaryPreviewTarget, 'resourceId' | 'incarnation' | 'accessVersion'>): {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
} => ({ resourceId, incarnation, accessVersion });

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
  ...args: [config: IRootPreviewConfig, projectId: string, originalPass: string, previewToken: string, expiresAtMs: number]
): Promise<IPreviewResourceGrant> {
  const [config, projectId, originalPass, previewToken, expiresAtMs] = args;
  const target = parsePreviewToken(previewToken);
  if (!config.ticketKey) throw new IdentityError('INVALID_CONFIG');
  if (!target || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 7 * 86400000) {
    throw new IdentityError('INVALID_REQUEST');
  }
  const bound = await captureResourceRead(config, projectId, originalPass);
  const runtime = await rootResourceRuntime(config, projectId, originalPass);
  const primary = new SqlResourceReadGuard(config.database);
  const authority = await FixedCredentialStoreReadAuthority.resume(
    projectId, originalPass, config.verifier, runtime.current, primary, bound.original, new CurrentIdentity(runtime.sessions, runtime.sessions),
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
  await lease.confirm();
  lease.checkpoint();
  return { target: targetOf(held), proof };
}

function isMatchingPreviewClaims(
  parsed: Record<string, unknown> | null,
  expected: { readonly projectId: string; readonly previewToken: string; readonly kind: string; readonly page: string; readonly target: IPreviewResourceGrant['target'] },
): boolean {
  if (!parsed || parsed.type !== 'mosetta.resource-preview.v1' || parsed.projectId !== expected.projectId || parsed.previewToken !== expected.previewToken) return false;
  if (parsed.kind !== expected.kind || parsed.lookupKey !== `${expected.kind}/${expected.page}` || typeof parsed.nonce !== 'string') return false;
  if (!Number.isSafeInteger(parsed.expiresAtMs) || !Number.isSafeInteger(parsed.sourceGeneration) || (parsed.sourceGeneration as number) < 1) return false;
  if (typeof parsed.sourceKey !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.sourceKey)) return false;
  return Object.entries(expected.target).every(([key, val]) => parsed[key] === val);
}

/** A private native binding still verifies Root's own MAC: a host-supplied tuple is not proof. */
export async function openPreview(
  ...args: [config: IRootPreviewReadConfig, projectId: string, previewToken: string, value: IPreviewResourceGrant]
): Promise<{ props: IPreviewInvocationProps; isolationKey: string }> {
  const [config, projectId, previewToken, value] = args;
  if (!config.ticketKey) throw new IdentityError('INVALID_CONFIG');
  if (!isPreviewResourceGrant(value)) {
    logTelemetry('warn', 'preview.refused', { stage: 'open', reason: 'invalid_grant', projectId });
    throw new IdentityError('FORBIDDEN');
  }
  const parsed = await verifyToken(value.proof, config.ticketKey);
  const target = parsePreviewToken(previewToken);
  if (!target || !isMatchingPreviewClaims(parsed, { projectId, previewToken, kind: target.kind, page: target.page, target: value.target })) {
    logTelemetry('warn', 'preview.refused', { stage: 'open', reason: 'claims_mismatch', projectId, kind: target?.kind ?? null });
    throw new IdentityError('FORBIDDEN');
  }
  const claims = parsed as unknown as IPreviewClaims;
  await confirm(config, claims, 'open');
  return { props: { claims }, isolationKey: await ProjectCataloguePolicy.hash(value.proof) };
}

async function readPreviewRequestJson(request: Request): Promise<{ readonly path: string; readonly input: Record<string, unknown> }> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.search) throw new IdentityError('INVALID_REQUEST');
  const text = await request.text();
  if (text.length > 16_384) throw new IdentityError('INVALID_REQUEST');
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IdentityError('FORBIDDEN');
  return { path: url.pathname, input: input as Record<string, unknown> };
}

async function parsePreviewFetchRequest(request: Request, key: string): Promise<{ readonly path: '/get' | '/list'; readonly etag: string | null }> {
  const { path, input } = await readPreviewRequestJson(request);
  const fields = path === '/get' ? ['key', 'etag', 'providerKey'] : path === '/list' ? ['prefix', 'providerKey'] : [];
  if (!fields.length || Object.keys(input).some((name) => !fields.includes(name))) throw new IdentityError('FORBIDDEN');
  if (path === '/get') {
    if (input.key !== key || (input.etag !== null && typeof input.etag !== 'string')) throw new IdentityError('FORBIDDEN');
    return { path: '/get', etag: input.etag };
  }
  if (typeof input.prefix !== 'string' || !key.startsWith(input.prefix)) throw new IdentityError('FORBIDDEN');
  return { path: '/list', etag: null };
}

const isMatchingPreviewEntity = (
  entity: Awaited<ReturnType<SqlContentManifest['readEntityById']>>,
  claims: IPreviewClaims,
  selected: NonNullable<ReturnType<typeof parsePreviewToken>>,
): entity is NonNullable<Awaited<ReturnType<SqlContentManifest['readEntityById']>>> => Boolean(
  entity && !entity.deleted && entity.ownership.state === 'live'
  && entity.ownership.incarnation === claims.incarnation && entity.ownership.accessVersion === claims.accessVersion
  && entity.kind === selected.kind && entity.name === selected.page,
);

interface IPreviewNode {
  readonly id?: unknown;
  readonly reference?: unknown;
  readonly slot?: unknown;
  readonly children?: readonly IPreviewNode[];
  readonly [key: string]: unknown;
}

function prunePreviewChildren(
  children: readonly IPreviewNode[],
  projectNamespace: string,
  livePrefabs: ReadonlySet<string>,
): { readonly nodes: IPreviewNode[]; readonly changed: boolean } {
  let changed = false;
  const out: IPreviewNode[] = [];
  for (const child of children) {
    const nested = Array.isArray(child.children)
      ? prunePreviewChildren(child.children, projectNamespace, livePrefabs)
      : null;
    const unit = typeof child.reference === 'string' ? unitOf(child.reference) : null;
    if (unit && unit.namespace === projectNamespace && !livePrefabs.has(unit.name)) {
      changed = true;
      const body = nested ? nested.nodes : [];
      for (const item of body) {
        const { slot: _own, ...rest } = item;
        out.push(child.slot === undefined ? rest : { ...rest, slot: child.slot });
      }
      continue;
    }
    if (nested?.changed) {
      changed = true;
      out.push({ ...child, children: nested.nodes });
    } else {
      out.push(child);
    }
  }
  return { nodes: out, changed };
}

async function pruneMissingPrefabsInPreview(
  database: IRootPreviewReadConfig['database'],
  options: { readonly projectId: string; readonly projectNamespace: string; readonly bytes: Uint8Array<ArrayBuffer> },
): Promise<Uint8Array<ArrayBuffer>> {
  const text = new TextDecoder().decode(options.bytes);
  if (!text.includes('@live/')) return options.bytes;
  let doc: IPreviewNode;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return options.bytes;
    doc = parsed as IPreviewNode;
  } catch {
    // safe: non-JSON or malformed preview bytes are returned untouched
    return options.bytes;
  }
  const target = doc.root && typeof doc.root === 'object' && !Array.isArray(doc.root) ? doc.root as IPreviewNode : doc;
  if (!Array.isArray(target.children) || !target.children.length) return options.bytes;
  const { results } = await database.prepare(
    `SELECT e.name
       FROM project_content_entities e
       JOIN resource_ownership r USING (project_id, resource_id)
      WHERE e.project_id = ? AND e.kind = 'prefabs' AND e.deleted = 0
        AND e.live_rev IS NOT NULL AND r.state = 'live'`,
  ).bind(options.projectId).all<{ name: string }>();
  const livePrefabs = new Set((results ?? []).map((row) => row.name));
  const pruned = prunePreviewChildren(target.children, options.projectNamespace, livePrefabs);
  if (!pruned.changed) return options.bytes;
  const next = target === doc ? { ...doc, children: pruned.nodes } : { ...doc, root: { ...target, children: pruned.nodes } };
  const encoded = new TextEncoder().encode(JSON.stringify(next));
  return new Uint8Array(encoded);
}

async function resolvePreviewBlob(
  config: IRootPreviewReadConfig,
  claims: IPreviewClaims,
  selected: NonNullable<ReturnType<typeof parsePreviewToken>>,
): Promise<{ readonly provider: ReturnType<IRootPreviewReadConfig['providers']>[number]; readonly blobKey: string | null; readonly projectNamespace: string }> {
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
  const entity = await new SqlContentManifest(config.database).readEntityById(claims.projectId, claims.resourceId);
  if (!isMatchingPreviewEntity(entity, claims, selected)) throw new IdentityError('FORBIDDEN');
  const blobKey = selected.rev !== undefined
    ? entity.versions.find((version) => version.rev === selected.rev)?.blobKey ?? null
    : entity.drafts.find((draft) => draft.draftId === selected.draftId)?.blobKey ?? null;
  return { provider, blobKey, projectNamespace: source.project.namespace };
}

/** Fetch-only private document door over SqlContentManifest + immutable R2 blobs. */
export async function previewFetch(
  ...args: [config: IRootPreviewReadConfig, props: IPreviewInvocationProps, request: Request, fetchImpl?: typeof fetch]
): Promise<Response> {
  const [config, props, request, fetchImpl = fetch] = args;
  const { claims } = props;
  const selected = parsePreviewToken(claims.previewToken);
  if (!selected) throw new IdentityError('INVALID_REQUEST');
  const key = previewDocPath(selected);
  const { path, etag } = await parsePreviewFetchRequest(request, key);
  const { provider, blobKey, projectNamespace } = await resolvePreviewBlob(config, claims, selected);
  if (!blobKey) return path === '/list' ? Response.json([]) : new Response(null, { status: 404 });

  const raw = new StoreCapabilityCore({ provider, mode: 'read' }, async (url, init) => {
    await confirm(config, claims, 'fetch_send');
    checkpoint(claims.expiresAtMs, 'fetch_send', claims);
    return fetchImpl(url, init);
  });
  const response = path === '/get' ? await raw.conditionalGet(blobKey, etag) : await raw.get(blobKey);
  const { bytes, size } = await readBoundedResponseBody(response);
  await confirm(config, claims, 'fetch_after_read');
  checkpoint(claims.expiresAtMs, 'fetch_after_read', claims);
  if (path === '/list') return Response.json(response.ok ? [{ key, etag: response.headers.get('etag') ?? '', size, target: targetOf(claims) }] : []);
  const outputBytes = response.ok && bytes
    ? await pruneMissingPrefabsInPreview(config.database, { projectId: claims.projectId, projectNamespace, bytes })
    : bytes;
  const headers = new Headers(response.headers);
  if (outputBytes !== bytes) headers.delete('content-length');
  headers.set('x-mosetta-resource-target', JSON.stringify(targetOf(claims)).replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`));
  return new Response(outputBytes, { status: response.status, statusText: response.statusText, headers });
}
