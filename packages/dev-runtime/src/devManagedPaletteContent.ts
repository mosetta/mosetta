import { ContentError, ContentRepository, endpointSpecOf, pageReferences, prefabAsPage, projectNamespaceOf } from '@mosetta/content';
import type { IContentMeta, IPageDoc, IPrefabDoc, TContentKind, TContentSchemas } from '@mosetta/content';
import { contentBlobOf } from '@mosetta/content/manifest';
import { metaPath, versionPath } from '@mosetta/content/paths';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import { parseBlueprintRef } from '@mosetta/core/naming';
import {
  isManagedRoute, makeManagedPaletteChanges, managedPageOffers, managedRouteConflicts,
  parseManagedPageSelection, readManagedPaletteRelease, SystemPageError,
} from '@mosetta/host-platform/dev-palettes';
import type { IManagedPageOffer, IManagedPaletteRelease } from '@mosetta/host-platform/dev-palettes';
import type { IContentEntityRecord, IContentPaletteOrigin } from '@mosetta/host-platform/dev-palettes';
import type { IMutationActionContext } from './devContentMutations';
import type { IDevContentEnv } from './devContentProject';
import type { DevPlanningTransport, IResource, IState } from './devContentTransport';
import { parseValidatedDocument, resourceTargetDto } from './devContentValidation';
import { detectVirtualWorkbench } from './devVirtualWorkbench';

export interface IDevPaletteBundle {
  readonly native?: true;
  readonly pin: { readonly palette: string; readonly version: string };
  readonly url: string;
  readonly pages: Uint8Array | null;
}

export interface IDevPaletteAccess {
  readonly allowServerActions: boolean;
  readonly assetBase?: string;
}

export interface IDevManagedContentContext {
  readonly env: IDevContentEnv;
  readonly state: IState;
  readonly transport: DevPlanningTransport;
  readonly schemas: TContentSchemas;
}

function asManagedRelease(bundle: IDevPaletteBundle, assetBase?: string): IManagedPaletteRelease {
  const { palette, version } = bundle.pin;
  return {
    palette, version, source: bundle.native ? PRIMARY_TILE_HOST : undefined, assetBase: assetBase ?? bundle.url,
    bytes: bundle.pages ?? new TextEncoder().encode(JSON.stringify({ format: 1, palette, version, entries: [] })),
  };
}

function newResource(kind: TContentKind, name: string): IResource {
  return { kind, name, resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1, state: 'live' };
}

async function entityOf(repository: ContentRepository, resource: IResource, meta: IContentMeta): Promise<IContentEntityRecord> {
  const { kind, name } = resource;
  const live = meta.live === null ? null : await repository.load<IPageDoc | IPrefabDoc>(kind, name, meta.live);
  const drafts = await repository.listDrafts(kind, name);
  const liveBlob = live ? contentBlobOf(live.doc) : null;
  const pattern = live && kind === 'pages' ? (live.doc as IPageDoc).pattern : null;
  const nextRev = Math.max(0, ...Object.keys(meta.versions).map(Number)) + 1;
  return {
    kind, name, meta, locked: meta.locked === true, type: meta.type ?? null, endpoint: meta.endpoint ?? null,
    liveRev: meta.live, nextRev, names: meta.names ?? null, deleted: false,
    ownership: { ...resourceTargetDto(resource), projectId: 'dev', kind, lookupKey: `${kind}/${name}`, scopeId: 'common', state: 'live' },
    paletteOrigin: resource.paletteOrigin,
    detachedPrefabOrigin: resource.detachedPrefabOrigin,
    versions: liveBlob && meta.live !== null ? [{
      rev: meta.live, status: 'published', blobKey: liveBlob.key, blobSha256: liveBlob.sha256, pattern,
      rootsEntry: null, createdAtMs: 0,
    }] : [],
    drafts: drafts.map((draft) => ({
      draftId: draft.id, seq: draft.seq, baseRev: draft.baseRev ?? null, blobKey: '', blobSha256: '',
      title: draft.title ?? null, createdAt: draft.createdAt, pattern: draft.pattern ?? null, updatedAtMs: 0,
    })),
  };
}

async function localEntities(context: IDevManagedContentContext): Promise<IContentEntityRecord[]> {
  const repository = new ContentRepository(context.transport);
  const entities: IContentEntityRecord[] = [];
  const live = context.state.resources.filter((resource) => resource.state === 'live');
  for (let i = 0; i < live.length; i += 8) {
    const batch = await Promise.all(live.slice(i, i + 8).map(async (resource) => (
      entityOf(repository, resource, await repository.meta(resource.kind, resource.name))
    )));
    entities.push(...batch);
  }
  return entities;
}

export async function reviewDevPalettePages(context: IDevManagedContentContext, release: IDevPaletteBundle): Promise<IManagedPageOffer> {
  const [bundle, entities] = await Promise.all([readManagedPaletteRelease(asManagedRelease(release)), localEntities(context)]);
  return managedPageOffers(bundle, entities);
}

function requireServerApproval(change: ReturnType<typeof makeManagedPaletteChanges>[number], palette: string, allowed: boolean): void {
  const { document, kind } = change.incoming;
  const page = kind === 'prefabs' ? prefabAsPage(document as IPrefabDoc) : document as IPageDoc;
  const endpoint = endpointSpecOf(page);
  const refs = endpoint ? [page.reference] : pageReferences(page);
  if (refs.map(parseBlueprintRef).some((ref) => ref?.facet === 'server' && (!allowed || ref.pkg !== palette))) {
    throw new SystemPageError('SERVER_APPROVAL_REQUIRED', 'Approve the palette server actions before publishing this document', 403);
  }
}

async function writeManagedVersion(context: IDevManagedContentContext, change: ReturnType<typeof makeManagedPaletteChanges>[number]): Promise<IResource> {
  const { incoming: { kind, name, document }, existing, paletteOrigin } = change;
  const resource = context.state.resources.find((one) => one.resourceId === existing?.ownership.resourceId) ?? newResource(kind, name);
  const revision = existing?.nextRev ?? 1;
  const validated = parseValidatedDocument(kind, document, context.schemas);
  const meta = existing?.meta;
  const versions: IContentMeta['versions'] = { ...meta?.versions, [revision]: 'published' };
  if (meta?.live != null) versions[meta.live] = 'archived';
  await context.transport.write(versionPath(kind, name, revision), validated);
  await context.transport.write(metaPath(kind, name), {
    ...meta, scopeId: 'common', accessVersion: resource.accessVersion, live: revision, versions, locked: true,
    type: change.type ?? undefined, endpoint: change.endpoint ?? undefined, managed: paletteOrigin,
  });
  resource.paletteOrigin = paletteOrigin;
  if (!existing) context.state.resources.push(resource);
  return resource;
}

export async function planDevPalettePages(context: IDevManagedContentContext, input: {
  readonly bundle: IDevPaletteBundle;
  readonly selection?: unknown;
  readonly access: IDevPaletteAccess;
}): Promise<readonly IResource[]> {
  const release = asManagedRelease(input.bundle, input.access.assetBase);
  const selection = input.selection === undefined ? undefined : parseManagedPageSelection(input.selection);
  const [bundle, entities, config] = await Promise.all([
    readManagedPaletteRelease(release, selection?.digest), localEntities(context), context.transport.read('config.json'),
  ]);
  const changes = makeManagedPaletteChanges({ entries: bundle.entries, entities, release, selection, namespace: projectNamespaceOf(config) ?? 'dev' });
  const edited: IResource[] = [];
  const editor = release.source === PRIMARY_TILE_HOST && release.palette === '@mosetta/editor';
  for (const change of changes) {
    if (change.operation === 'unchanged') continue;
    if (!editor && change.incoming.kind === 'pages' && change.incoming.name === 'workbench' && await detectVirtualWorkbench(context.env)) {
      throw new SystemPageError('NAME_IN_USE', 'The Workbench page is already present');
    }
    requireServerApproval(change, release.palette, input.access.allowServerActions);
    edited.push(await writeManagedVersion(context, change));
  }
  return edited;
}

function requireManaged(context: IMutationActionContext): IContentPaletteOrigin {
  const { resource, meta } = context;
  if (!resource.paletteOrigin || !meta?.locked || meta.live === null) throw new ContentError('CONFLICT', 'The document is not a managed palette release');
  return resource.paletteOrigin;
}

export async function detachDevPalettePage(context: IMutationActionContext): Promise<Record<string, unknown>> {
  const origin = requireManaged(context);
  const { resource, transport, meta } = context;
  await transport.write(metaPath(resource.kind, resource.name), { ...meta, managed: undefined, locked: false, accessVersion: resource.accessVersion + 1 });
  resource.paletteOrigin = undefined;
  if (resource.kind === 'prefabs') resource.detachedPrefabOrigin = origin;
  resource.accessVersion++;
  return { target: resourceTargetDto(resource) };
}

export async function copyDevPalettePage(context: IMutationActionContext): Promise<Record<string, unknown>> {
  requireManaged(context);
  const { resource, repository, input, schemas } = context;
  const { kind } = resource;
  const { name, pattern } = input;
  if (typeof name !== 'string' || !schemas.entityName.safeParse(name).success) throw new ContentError('CONFLICT', 'Choose a valid name for the copy');
  if (kind === 'pages') {
    if (!isManagedRoute(pattern)) throw new ContentError('CONFLICT', 'Choose a valid route for the copy');
    const entities = await localEntities(context);
    if (managedRouteConflicts(entities)(pattern)) throw new ContentError('CONFLICT', 'The route is already occupied');
  }
  const source = await repository.load<IPageDoc | IPrefabDoc>(kind, resource.name);
  const next = newResource(kind, name);
  const document = kind === 'pages' ? { ...source.doc, pattern } : source.doc;
  const draftId = await repository.create(kind, name, document, 'common', source.meta.type);
  context.state.resources.push(next);
  return { draftId, target: resourceTargetDto(next), name };
}
