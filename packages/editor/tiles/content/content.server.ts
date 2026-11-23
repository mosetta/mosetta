import { CONTENT_REUSE_TOKEN, CONTENT_MUTATIONS_TOKEN, ManagedContentSnapshot, mutationValue } from '@mosetta/content';
import type { IContentMutationPort, IContentMutationTarget, IContentReusePort } from '@mosetta/content';
import { ContentMutationAction, mutationTargetSchema, EditorContentMutations, EditorContentReuse } from './contentBase';
// The editor's content persistence server module: the real API behind the visual editor.
// Runs in a Worker Loader isolate; all disk access goes through the opt-in content transport to the
// provider. Mutations use the host's private typed command door; the isolate receives no raw writer.
import {
  ContentError,
  ContentRepository,
  ContentSchemas,
  CONTENT_REPOSITORY_TOKEN,
  DevContentTransport,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
  prefabAsPage,
} from '@mosetta/content';
import type { IContentTransport } from '@mosetta/content';
import { CONTENT_TRANSPORT_TOKEN } from '@mosetta/content';
import { CONFIG_PATH, draftPath } from '@mosetta/content/paths';
import { DiInject, DiServerAction, defineServerSide, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { isEndpointDoc } from '@mosetta/content';
import type { TPageStart } from './pagePreset';
import {
  createPageDraftToken,
  createPageToken,
  deletePageToken,
  discardPageDraftToken,
  forkPageDraftToken,
  IKindInput,
  IPageDraftListItem,
  IPageListEntry,
  IPaletteDrafts,
  IPaletteRoles,
  IPrefabTree,
  listComponentsToken,
  listPagesToken,
  loadPageDraftToken,
  loadPageToken,
  paletteDraftsToken,
  paletteRolesToken,
  prefabTreesToken,
  publishedPrefabsToken,
  projectConfigToken,
  publishPageToken,
  movePageToken,
  refreshLiveSiteToken,
  savePageDraftToken,
} from './contentCommon';
import {
  CATALOG_TOKEN,
  CatalogService,
  CONTENT_PUBLISH,
  ContentAction,
  editedFormOf,
  endpointIssues,
  pageReferences,
  referenceIssues,
  storedFormOf,
} from './contentBase';
import { CONTENT_TOOLS } from './contentTools';

// ---- pages and prefabs ----

@DiServerAction(listPagesToken)
class ListPagesAction extends ContentAction<IKindInput & { scopeId?: string }, { pages: IPageListEntry[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional(), scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional() });
  }

  // The listing carries ROUTES: patterns are versioned with the documents. The live one is read
  // off the publish markers (the route table itself), a draft's comes with its summary — one
  // listing and the entities side by side, no document opened twice. A prefab has no route.
  protected async run({ kind = 'pages', scopeId }: IKindInput & { scopeId?: string }) {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const content = new ContentRepository(snapshot);
    const [entities, live] = await Promise.all([
      content.list(kind),
      kind === 'pages' ? content.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    const pages: IPageListEntry[] = entities.filter((entity) => (scopeId === undefined || entity.meta.scopeId === scopeId) && this.readable(entity.meta)).map((entity) => ({
      name: entity.name,
      target: snapshot.target(kind, entity.name),
      meta: entity.meta,
      drafts: entity.drafts.map(({ pattern, ...draft }): IPageDraftListItem => ({ ...draft, pattern: kind === 'pages' ? pattern ?? null : null })),
      livePattern: kind === 'pages' && entity.meta.live != null ? live.get(entity.name) ?? null : null,
    }));
    return { pages };
  }
}

type TLoadInput = { name: string; rev?: number } & IKindInput;

@DiServerAction(loadPageToken)
class LoadPageAction extends ContentAction<TLoadInput, { page: ILoadedContent<IPageDoc>; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision.optional(), kind: s.contentKind.optional() });
  }

  protected async run({ name, rev, kind = 'pages' }: TLoadInput) {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const loaded = await new ContentRepository(snapshot).load<unknown>(kind, name, rev);
    return { page: { ...loaded, doc: editedFormOf(kind, loaded.doc) }, target: snapshot.target(kind, name) };
  }
}

type TDraftInput = { name: string; draftId: string } & IKindInput;

@DiServerAction(loadPageDraftToken)
class LoadPageDraftAction extends ContentAction<TDraftInput, { draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  protected async run({ name, draftId, kind = 'pages' }: TDraftInput) {
    const snapshot = new ManagedContentSnapshot(this.transport);
    if (this.authorizedMeta && this.authorizedMeta.kind === kind && this.authorizedMeta.name === name) {
      const doc = await snapshot.read(draftPath(kind, name, draftId));
      if (doc == null) throw new ContentError('NO_DRAFT', `${kind}/${name} has no draft ${draftId}`);
      return { draft: { name, id: draftId, doc: editedFormOf(kind, doc) }, target: snapshot.target(kind, name) };
    }
    const loaded = await new ContentRepository(snapshot).loadDraft<unknown>(kind, name, draftId);
    return { draft: { ...loaded, doc: editedFormOf(kind, loaded.doc) }, target: snapshot.target(kind, name) };
  }
}

type TPageInput = { name: string; page: IPageDoc; preset?: boolean } & IKindInput;

@DiServerAction(createPageToken)
class CreatePageAction extends ContentMutationAction<TPageInput & { scopeId: string }, { draftId: string; target: IContentMutationTarget; started?: TPageStart; doc?: IPageDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ name: schemas.entityName, page: schemas.pageDoc, scopeId: builder.string().min(1).max(200), preset: builder.boolean().optional(), kind: schemas.contentKind.optional() }) as unknown as ZodType<TPageInput & { scopeId: string }>;
  }

  protected async run({ name, page, scopeId, preset, kind = 'pages' }: TPageInput & { scopeId: string }) {
    const created = mutationValue(await this.mutations.create({ name, kind, scopeId, document: storedFormOf(kind, page), preset, ...(kind === 'prefabs' ? { type: 'unit' as const } : {}) }));
    const rawDoc = (created as { readonly doc?: unknown }).doc;
    return rawDoc !== undefined ? { ...created, doc: editedFormOf(kind, rawDoc) } : created;
  }
}

type TSaveInput = { target: IContentMutationTarget; name: string; draftId: string; page: IPageDoc } & IKindInput;

@DiServerAction(savePageDraftToken)
class SavePageDraftAction extends ContentMutationAction<TSaveInput, { warnings: string[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, page: schemas.pageDoc, kind: schemas.contentKind.optional() }) as unknown as ZodType<TSaveInput>;
  }

  protected async run({ name, target, draftId, page, kind = 'pages' }: TSaveInput) {
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, page) }));
    const warnings = kind === 'pages' && isEndpointDoc(page) ? endpointIssues(page) : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    return { warnings };
  }
}

type TCreateDraftInput = { target: IContentMutationTarget; name: string; fromRev?: number } & IKindInput;

@DiServerAction(createPageDraftToken)
class CreatePageDraftAction extends ContentMutationAction<TCreateDraftInput, { draftId: string; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, fromRev: schemas.revision.optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ target, fromRev }: TCreateDraftInput) {
    return { ...mutationValue(await this.mutations.fork({ target, source: { revision: fromRev } })), target };
  }
}

@DiServerAction(forkPageDraftToken)
class ForkPageDraftAction extends ContentMutationAction<TPageInput & { target: IContentMutationTarget }, { draftId: string; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, page: schemas.pageDoc, kind: schemas.contentKind.optional() }) as unknown as ZodType<TPageInput & { target: IContentMutationTarget }>;
  }

  protected async run({ target, page, kind = 'pages' }: TPageInput & { target: IContentMutationTarget }) {
    return { ...mutationValue(await this.mutations.fork({ target, source: { document: storedFormOf(kind, page) } })), target };
  }
}

type TPublishInput = TDraftInput & { target: IContentMutationTarget; title?: string };

@DiServerAction(publishPageToken)
class PublishPageAction extends ContentMutationAction<TPublishInput, { live: number }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, title: builder.string().max(80).optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId, title }: TPublishInput) {
    return mutationValue(await this.mutations.publish({ target, draftId, title }));
  }
}

@DiServerAction(publishedPrefabsToken)
class PublishedPrefabsAction extends ContentAction<{}, { namespace: string | null; prefabs: readonly { name: string; rev: number }[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected run() {
    return this.reuse.publishedPrefabs({});
  }
}

@DiServerAction(prefabTreesToken)
class PrefabTreesAction extends ContentAction<{ names: string[] }, { prefabs: IPrefabTree[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ names: builder.array(schemas.entityName).max(100) });
  }

  protected async run({ names }: { names: string[] }) {
    const result = await this.reuse.publishedPrefabs({ names });
    return { prefabs: result.prefabs.flatMap(({ name, rev, doc }): IPrefabTree[] => doc ? [{ name, rev, doc: prefabAsPage(doc) }] : []) };
  }
}

/** the project's content config as it is — a project-wide block (i18n) reads its languages */
@DiServerAction(projectConfigToken)
class ProjectConfigAction extends ContentAction<{}, { config: Record<string, unknown> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    const config = await this.transport.read(CONFIG_PATH).catch(() => null);
    return { config: config && typeof config === 'object' && !Array.isArray(config) ? config as Record<string, unknown> : {} };
  }
}

@DiServerAction(refreshLiveSiteToken)
class RefreshLiveSiteAction extends ContentAction<{}, { refreshed: boolean }> {
  protected override readonly projectWide = true;

  protected override readonly permission = CONTENT_PUBLISH;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    return { refreshed: await this.content.refreshLiveSite() };
  }
}

@DiServerAction(discardPageDraftToken)
class DiscardPageDraftAction extends ContentMutationAction<TDraftInput & { target: IContentMutationTarget }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId }: TDraftInput & { target: IContentMutationTarget }) {
    return mutationValue(await this.mutations.discard({ target, draftId }));
  }
}

type TNameInput = { name: string } & IKindInput;

@DiServerAction(deletePageToken)
class DeletePageAction extends ContentMutationAction<TNameInput & { target: IContentMutationTarget }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, kind: schemas.contentKind.optional() });
  }

  protected async run({ target }: TNameInput & { target: IContentMutationTarget }) {
    return mutationValue(await this.mutations.delete({ target }));
  }
}

@DiServerAction(movePageToken)
class MovePageAction extends ContentMutationAction<TNameInput & { target: IContentMutationTarget; scopeId: string; newName?: string }, { target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, kind: schemas.contentKind.optional(), scopeId: builder.string().min(1).max(200), newName: schemas.entityName.optional() });
  }

  protected async run({ target, scopeId, newName }: TNameInput & { target: IContentMutationTarget; scopeId: string; newName?: string }) {
    return mutationValue(await this.mutations.move({ target, scopeId, ...(newName === undefined ? {} : { name: newName }) }));
  }
}

// ---- catalog ----

@DiServerAction(listComponentsToken)
class ListComponentsAction extends ContentAction<{ types?: string[] }, { components: ICatalogEntry[]; distributions: IDistributionEntry[]; prefabs: ILibraryPrefabEntry[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({ types: builder.array(builder.string()).optional() });
  }

  protected async run({ types }: { types?: string[] }) {
    const [components, distributions, prefabs] = await Promise.all([this.catalog.entries(types), this.catalog.distributions(), this.catalog.libraryPrefabs()]);
    return { components, distributions, prefabs };
  }
}

@DiServerAction(paletteRolesToken)
class PaletteRolesAction extends ContentAction<{}, { palettes: IPaletteRoles[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    return { palettes: await this.catalog.roles() };
  }
}

@DiServerAction(paletteDraftsToken)
class PaletteDraftsAction extends ContentAction<{}, { palettes: IPaletteDrafts[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    return { palettes: await this.catalog.drafts() };
  }
}

// Protected resource writes use the event-bound typed host port. Managed transport is read-only.
export default defineServerSide({
  services: [
    DevContentTransport,
    EditorContentMutations,
    EditorContentReuse,
    PublishedPrefabsAction,
    ContentRepository,
    CatalogService,
    ListPagesAction,
    LoadPageAction,
    LoadPageDraftAction,
    CreatePageAction,
    SavePageDraftAction,
    CreatePageDraftAction,
    ForkPageDraftAction,
    PublishPageAction,
    ProjectConfigAction,
    RefreshLiveSiteAction,
    PrefabTreesAction,
    DiscardPageDraftAction,
    DeletePageAction,
    MovePageAction,
    ListComponentsAction,
    PaletteDraftsAction,
    PaletteRolesAction,
    // the same work as an assistant's tools — what a site's MCP address offers (contentTools.ts)
    ...CONTENT_TOOLS,
  ],
});
