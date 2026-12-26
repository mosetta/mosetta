import { ContentError, contentBlobOf, draftTitleOf, endpointIssues, endpointSpecOf, isEndpointDoc, MAX_PUBLISHED_BYTES, pageAsPrefab, pageReferences, prefabAsPage, publishedFormOf, PublishValidationError, referenceIssues, revisionTitleOf, startedPage } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget, IPageDoc, IPrefabDoc, TContentMutationResult } from '@mosetta/content';
import { resolveDocumentMediaRefs, SqlMediaLibrary } from '@mosetta/tenancy';
import { PageEditEngine } from '@mosetta/content/pageEdits';
import { isEntryTransitivelyPrivate, privateTileIdsOf, rootsEntryOf, variantTilesOf } from '@mosetta/content/roots';
import type { IRootsEntryOptions } from '@mosetta/content/roots';
import { routePatternIssue } from '@mosetta/core/internal';
import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import type { IStoreCapability } from '@mosetta/stores';
import type { IContentEntityRecord, IResourceAuthorityCheck, IResourceMutationIntent, IResourceOwnership } from '@mosetta/tenancy';
import { mapManifestFailure } from './contentExecutorHelpers';
import type { IContentActionHost, IParsedTargetAction } from './contentExecutorHelpers';
import { putImmutableBlob, syncSiteManifest } from './manifestSync';
import { assertNotReservedSiteRoute } from './reservedRoutes';

// Index the exact immutable bytes before the manifest can expose the new draft or version.
async function putIndexedBlob(host: IContentActionHost, store: IStoreCapability, document: unknown) {
  const mediaSql = new SqlMediaLibrary(host.state.database);
  const refs = await resolveDocumentMediaRefs(mediaSql, host.state.binding.projectId, document);
  const blob = await putImmutableBlob(store, document);
  await mediaSql.index(host.state.binding.projectId, [{ blobKey: blob.key, refs }]);
  return blob;
}

export interface ICreateActionCallbacks {
  readonly onTrace: (info: { readonly kind: TContentKind; readonly name: string; readonly ownership?: IResourceOwnership; readonly check?: IResourceAuthorityCheck }) => void;
}

export interface ITargetActionContext {
  readonly host: IContentActionHost;
  readonly projectId: string;
  readonly entity: IContentEntityRecord;
  readonly target: IContentMutationTarget;
  readonly check: IResourceAuthorityCheck;
  readonly parsed: IParsedTargetAction;
  readonly input: Record<string, unknown>;
}

function parseCreateInput(host: IContentActionHost, input: Record<string, unknown>): {
  readonly kind: TContentKind;
  readonly name: string;
  readonly scopeId: string;
  readonly prefabType: 'page' | 'unit' | null;
  readonly preset: boolean;
} | null {
  if ((input.kind !== 'pages' && input.kind !== 'prefabs')
    || !host.state.schemas.entityName.safeParse(input.name).success
    || !AccessPassPolicy.text(input.scopeId, 200)
    || (input.type !== undefined && input.type !== 'page' && input.type !== 'unit')
    || (input.preset !== undefined && typeof input.preset !== 'boolean')) {
    return null;
  }
  return {
    kind: input.kind,
    name: input.name as string,
    scopeId: input.scopeId,
    prefabType: input.kind === 'prefabs' ? (input.type ?? 'unit') : null,
    preset: input.preset === true,
  };
}

async function applyPagePreset(
  host: IContentActionHost,
  store: IStoreCapability,
  document: unknown,
): Promise<{ readonly document: unknown; readonly startedFrom?: 'pagePreset' | 'home' }> {
  const initial = await host.loadPreset(store);
  const page = document as IPageDoc;
  const placed = initial ? startedPage(initial.blocks, page.children ?? []) : null;
  if (!placed?.started) return { document };
  return { document: host.validateDocument('pages', { ...page, children: placed.children }), startedFrom: initial!.from };
}

export async function executeCreateAction(
  host: IContentActionHost,
  input: Record<string, unknown>,
  callbacks: ICreateActionCallbacks,
): Promise<TContentMutationResult<Record<string, unknown>>> {
  const projectId = host.state.binding.projectId;
  const parsed = parseCreateInput(host, input);
  if (!parsed) return { ok: false, code: 'INVALID_INPUT' };
  const { kind, name, scopeId, prefabType, preset } = parsed;
  callbacks.onTrace({ kind, name });
  let document = host.validateDocument(kind, input.document);
  if (kind === 'pages') assertNotReservedSiteRoute((document as { pattern?: unknown }).pattern);
  const ownership: IResourceOwnership = {
    projectId, resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1,
    kind, lookupKey: `${kind}/${name}`, scopeId, state: 'live',
  };
  callbacks.onTrace({ kind, name, ownership });
  const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ action: 'create', kind, name, scopeId }));
  const intent: IResourceMutationIntent = {
    operationId: crypto.randomUUID(), projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation,
    accessVersion: 1, operation: 'save', payloadDigest, recovery: { payload: '{}' },
  };
  const check = await host.authorize(intent, ownership);
  callbacks.onTrace({ kind, name, ownership, check });

  if (await host.manifests.readEntity(projectId, kind, name)) return { ok: false, code: 'ALREADY_EXISTS' };
  const store = host.openStore(check);
  let startedFrom: 'pagePreset' | 'home' | undefined;
  if (kind === 'pages' && preset) {
    const applied = await applyPagePreset(host, store, document);
    document = applied.document;
    startedFrom = applied.startedFrom;
  }

  const draftId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const draftTitle = draftTitleOf(draftId);
  const stamped = { ...(document as object), seq: 1, createdAt, title: draftTitle };
  const patternValue = (stamped as { pattern?: unknown }).pattern;
  const blob = await putIndexedBlob(host, store, stamped);
  const committed = await host.manifests.create(check, {
    projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation, scopeId, kind, name,
    type: prefabType, endpoint: kind === 'pages' ? endpointSpecOf(stamped)?.kind ?? null : null,
    initialDraft: { draftId, blobKey: blob.key, blobSha256: blob.sha256, createdAt, title: draftTitle, pattern: kind === 'pages' && typeof patternValue === 'string' ? patternValue : null },
  });
  if (!committed.ok) return mapManifestFailure(committed);
  return {
    ok: true,
    target: { resourceId: committed.ownership.resourceId, incarnation: committed.ownership.incarnation, accessVersion: committed.ownership.accessVersion },
    draftId,
    ...(startedFrom ? { started: startedFrom } : {}),
  };
}

const assertSameEndpoint = (doc: unknown, expected: 'handler' | 'action' | null): void => {
  if ((endpointSpecOf(doc)?.kind ?? null) !== expected) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
};

async function resolveForkBase(ctx: ITargetActionContext, store: IStoreCapability): Promise<{ readonly baseDoc: Record<string, unknown>; readonly baseRev: number | null }> {
  const { host, entity, parsed } = ctx;
  if (parsed.forkSource!.document !== undefined) {
    assertSameEndpoint(parsed.forkSource!.document, entity.endpoint);
    const baseDoc = parsed.forkSource!.document as Record<string, unknown>;
    const baseRev = Number.isInteger(baseDoc.baseRev) && (baseDoc.baseRev as number) >= 1 ? (baseDoc.baseRev as number) : null;
    return { baseDoc, baseRev };
  }
  const revToLoad = parsed.forkSource!.revision ?? entity.liveRev;
  const version = revToLoad != null ? entity.versions.find((v) => v.rev === revToLoad) : undefined;
  if (!version) throw new ContentError('NO_REVISION', `${entity.kind}/${entity.name} has no published revision ${revToLoad ?? '(none)'}`);
  const loaded = await host.readBlob(store, version.blobKey);
  if (!loaded || typeof loaded !== 'object') throw new ContentError('NO_REVISION', `${entity.kind}/${entity.name} revision ${version.rev} blob is missing`);
  assertSameEndpoint(loaded, entity.endpoint);
  return { baseDoc: { ...(loaded as Record<string, unknown>), baseRev: version.rev }, baseRev: version.rev };
}

export async function executeForkAction(ctx: ITargetActionContext, store: IStoreCapability): Promise<TContentMutationResult<Record<string, unknown>>> {
  const { host, projectId, entity, target, check } = ctx;
  const { baseDoc, baseRev } = await resolveForkBase(ctx, store);
  const nextDraftId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const draftTitle = draftTitleOf(nextDraftId);
  const stamped = { ...baseDoc, seq: 1, createdAt, title: draftTitle };
  const patternValue = (stamped as { pattern?: unknown }).pattern;
  if (entity.kind === 'pages' && ctx.parsed.forkSource?.document !== undefined) assertNotReservedSiteRoute(patternValue);
  const blob = await putIndexedBlob(host, store, stamped);
  const committed = await host.manifests.forkDraft(check, {
    projectId, ...target, draftId: nextDraftId, baseRev, blobKey: blob.key, blobSha256: blob.sha256, createdAt, title: draftTitle,
    pattern: entity.kind === 'pages' && typeof patternValue === 'string' ? patternValue : null,
  });
  return committed.ok ? { ok: true, draftId: nextDraftId } : mapManifestFailure(committed);
}

async function applyReplacementSave(ctx: ITargetActionContext, store: IStoreCapability, options: { readonly blobKey: string; readonly nextSeq: number }): Promise<unknown> {
  const { host, entity, parsed } = ctx;
  const oldDoc = await host.readBlob(store, options.blobKey) as Record<string, unknown> | null;
  if (!oldDoc || typeof oldDoc !== 'object') throw new ContentError('NO_DRAFT', `${entity.kind}/${entity.name} draft ${parsed.draftId} blob is missing`);
  const fields = Object.fromEntries(['createdAt', 'title', 'baseRev'].filter((key) => Object.hasOwn(oldDoc, key)).map((key) => [key, oldDoc[key]]));
  const previous = entity.kind === 'prefabs' ? prefabAsPage(oldDoc as unknown as IPrefabDoc) : oldDoc as unknown as IPageDoc;
  const proposed = entity.kind === 'prefabs' ? prefabAsPage(parsed.saveDoc as IPrefabDoc) : parsed.saveDoc as IPageDoc;
  const page = { ...PageEditEngine.replacedPage(previous, { ...proposed, ...fields }), seq: options.nextSeq };
  return entity.kind === 'prefabs' ? pageAsPrefab(page) : page;
}

function saveMetadataOf(entity: ITargetActionContext['entity'], doc: unknown): { readonly title?: string; readonly pattern?: string } {
  const title = typeof (doc as { title?: unknown }).title === 'string' ? (doc as { title: string }).title : undefined;
  const pattern = entity.kind === 'pages' && typeof (doc as { pattern?: unknown }).pattern === 'string' ? (doc as { pattern: string }).pattern : undefined;
  if (entity.kind === 'pages') assertNotReservedSiteRoute(pattern);
  return { title, pattern };
}

export async function executeSaveAction(ctx: ITargetActionContext, store: IStoreCapability): Promise<TContentMutationResult<Record<string, unknown>>> {
  const { host, projectId, entity, target, check, parsed, input } = ctx;
  const oldDraft = entity.drafts.find((d) => d.draftId === parsed.draftId);
  if (!oldDraft) throw new ContentError('NO_DRAFT', `${entity.kind}/${entity.name} has no draft ${parsed.draftId}`);
  if (!Number.isSafeInteger(oldDraft.seq) || oldDraft.seq >= Number.MAX_SAFE_INTEGER) throw new ContentError('CONFLICT', 'Invalid stored sequence');
  if ((endpointSpecOf(parsed.saveDoc)?.kind ?? null) !== entity.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  const nextSeq = (parsed.saveDoc as { seq: number }).seq;
  if (nextSeq !== oldDraft.seq + 1) throw new ContentError('CONFLICT', `Draft seq ${nextSeq} does not follow stored seq ${oldDraft.seq}`);

  const finalDoc = input.replacement === true
    ? await applyReplacementSave(ctx, store, { blobKey: oldDraft.blobKey, nextSeq })
    : parsed.saveDoc;
  const { title, pattern } = saveMetadataOf(entity, finalDoc);
  const blob = await putIndexedBlob(host, store, finalDoc);
  const committed = await host.manifests.saveDraft(check, {
    projectId, ...target, draftId: parsed.draftId!, expectedSeq: nextSeq - 1, blobKey: blob.key, blobSha256: blob.sha256,
    ...(title !== undefined ? { title } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
  });
  return committed.ok ? { ok: true } : mapManifestFailure(committed);
}

async function privatePrefabsForRefs(
  host: IContentActionHost,
  projectId: string,
  refs: readonly string[],
): Promise<Set<string> | undefined> {
  if (!refs.some((ref) => ref.includes('/prefab'))) return undefined;
  const manifest = await host.manifests.buildManifest(projectId);
  const flagged = Object.entries(manifest.roots.prefabs)
    .filter(([, entry]) => isEntryTransitivelyPrivate(entry, manifest.roots.prefabs, { namespace: manifest.config.namespace }))
    .map(([prefabName]) => prefabName);
  return flagged.length ? new Set(flagged) : undefined;
}

async function validatePublishedDocument(
  ctx: ITargetActionContext,
  published: unknown,
): Promise<{ readonly livePattern: string | null; readonly rootsOptions?: IRootsEntryOptions }> {
  const { host, projectId, entity } = ctx;
  const { kind, name } = entity;
  const issues: string[] = [];
  const shape = (kind === 'prefabs' ? host.state.schemas.prefabDoc : host.state.schemas.pageDoc).safeParse(published);
  if (!shape.success) issues.push(...shape.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  const edited: IPageDoc = kind === 'prefabs' ? prefabAsPage(published as IPrefabDoc) : published as IPageDoc;
  const address = kind === 'pages' && isEndpointDoc(published);
  const refs = address ? [] : pageReferences(edited);
  let tileOptions: IRootsEntryOptions | undefined;
  if (address) {
    issues.push(...endpointIssues(edited));
  } else {
    const descriptors = await host.state.catalogue.descriptors(refs);
    issues.push(...referenceIssues(refs, new Set(descriptors.map((d) => d.id)), kind, name));
    issues.push(...treeSettingsIssues(edited, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine));
    tileOptions = { privateTiles: privateTileIdsOf(descriptors), variantTiles: variantTilesOf(descriptors) };
  }
  const fromDrafts = (published as IPageDoc).previewOverride;
  if (fromDrafts) issues.push(`this page shows blocks from drafts (${fromDrafts}) — release them, then take the released version in each block's version menu`);
  let livePattern: string | null = null;
  const privatePrefabs = address ? undefined : await privatePrefabsForRefs(host, projectId, refs);
  if (kind === 'pages') {
    const pattern = (published as { pattern?: unknown }).pattern;
    livePattern = typeof pattern === 'string' ? pattern : null;
    assertNotReservedSiteRoute(livePattern);
    const patternIssue = livePattern !== null ? routePatternIssue(livePattern) : null;
    if (patternIssue && !issues.some((one) => one.startsWith('pattern:'))) issues.push(`pattern: ${patternIssue}`);
    issues.push(...await host.pagePublishIssues({ projectId, name, livePattern, refs }));
  }
  if (issues.length > 0) throw new PublishValidationError(issues);
  return { livePattern, rootsOptions: { ...tileOptions, privatePrefabs } };
}

async function assertMediaPublishable(host: IContentActionHost, stored: unknown): Promise<void> {
  try {
    await host.state.assertPublishedMedia?.(stored);
  } catch (error) {
    if (error instanceof IdentityError && ['FORBIDDEN', 'INVALID_REQUEST'].includes(error.code)) {
      throw new PublishValidationError(['Referenced media is not publishable']);
    }
    throw error;
  }
}

export async function executePublishAction(ctx: ITargetActionContext, store: IStoreCapability): Promise<TContentMutationResult<Record<string, unknown>>> {
  const { host, projectId, entity, target, check, parsed } = ctx;
  const draft = entity.drafts.find((d) => d.draftId === parsed.draftId);
  if (!draft) throw new ContentError('NO_DRAFT', `${entity.kind}/${entity.name} has no draft ${parsed.draftId}`);
  // The dialog approved this saved draft. The manifest checks its sequence again at commit.
  if (parsed.expectedDraftSeq !== undefined && parsed.expectedDraftSeq !== draft.seq) {
    throw new ContentError('CONFLICT', 'The draft changed after media approval');
  }
  const stored = await host.readBlob(store, draft.blobKey);
  if (!stored || typeof stored !== 'object') throw new ContentError('NO_DRAFT', `${entity.kind}/${entity.name} draft ${parsed.draftId} blob is missing`);
  if ((endpointSpecOf(stored)?.kind ?? null) !== entity.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
  await assertMediaPublishable(host, stored);

  const published = publishedFormOf(stored);
  const { livePattern, rootsOptions } = await validatePublishedDocument(ctx, published);
  if (contentBlobOf(published).bytes.byteLength > MAX_PUBLISHED_BYTES) {
    throw new ContentError('TOO_LARGE', `${entity.kind}/${entity.name}: published document exceeds ${MAX_PUBLISHED_BYTES / 1024} KiB`);
  }
  const blob = await putIndexedBlob(host, store, published);
  const committed = await host.manifests.publish(check, {
    projectId, ...target, blobKey: blob.key, blobSha256: blob.sha256, pattern: livePattern,
    rootsEntry: rootsEntryOf(entity.kind, published, rootsOptions), generation: crypto.randomUUID(), draftId: draft.draftId, expectedDraftSeq: draft.seq,
    title: revisionTitleOf(parsed.publishTitle),
    ...(entity.kind === 'pages' ? { endpoint: endpointSpecOf(published)?.kind ?? null } : {}),
  });
  if (!committed.ok) return mapManifestFailure(committed);
  await syncSiteManifest(host.openSyncStore(), host.manifests, projectId, committed.revision);
  return { ok: true, live: committed.rev };
}
