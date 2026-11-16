// The editor's content persistence server module: the real API behind the visual editor.
// Runs in a Worker Loader isolate; all disk access goes through the opt-in content transport to the
// provider. This module is the TRUSTED writer: it includes DevContentTransport in its
// services — that line IS the write capability (the framework blesses nothing by default).
import {
  ContentError,
  ContentRepository,
  ContentSchemas,
  CONTENT_REPOSITORY_TOKEN,
  DevContentTransport,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  IBlueprintNodeDoc,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
  IPrefabDoc,
  prefabAsPage,
} from '@mosetta/content';
import type { ContentKind, IContentTransport } from '@mosetta/content';
import { CONTENT_TRANSPORT_TOKEN } from '@mosetta/content';
import { CONFIG_PATH } from '@mosetta/content/paths';
import { DiInject, DiServerAction, defineServerSide, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { isEndpointDoc } from '@mosetta/content';
import { homeFrameOf, PAGE_PRESET, startedPage } from './pagePreset';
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
  projectConfigToken,
  publishPageToken,
  refreshLiveSiteToken,
  savePageDraftToken,
} from './contentCommon';
import {
  CATALOG_TOKEN,
  CatalogService,
  CONTENT_PUBLISH,
  CONTENT_EDIT,
  CONTENT_DELETE,
  ContentAction,
  editedFormOf,
  endpointIssues,
  pageReferences,
  Publisher,
  PUBLISHER_TOKEN,
  referenceIssues,
  storedFormOf,
} from './contentBase';
import { CONTENT_TOOLS } from './contentTools';

// ---- pages and prefabs ----

@DiServerAction(listPagesToken)
class ListPagesAction extends ContentAction<IKindInput & { scopeId?: string }, { pages: IPageListEntry[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional(), scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional() });
  }

  // The listing carries ROUTES: patterns are versioned with the documents. The live one is read
  // off the publish markers (the route table itself), a draft's comes with its summary — one
  // listing and the entities side by side, no document opened twice. A prefab has no route.
  protected async run({ kind = 'pages', scopeId }: IKindInput & { scopeId?: string }) {
    const [entities, live] = await Promise.all([
      this.content.list(kind),
      kind === 'pages' ? this.content.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    const pages: IPageListEntry[] = entities.filter((entity) => (scopeId === undefined || entity.meta.scopeId === scopeId) && this.readable(entity.meta)).map((entity) => ({
      name: entity.name,
      meta: entity.meta,
      drafts: entity.drafts.map(({ pattern, ...draft }): IPageDraftListItem => ({ ...draft, pattern: kind === 'pages' ? pattern ?? null : null })),
      livePattern: kind === 'pages' && entity.meta.live != null ? live.get(entity.name) ?? null : null,
    }));
    return { pages };
  }
}

type TLoadInput = { name: string; rev?: number } & IKindInput;

@DiServerAction(loadPageToken)
class LoadPageAction extends ContentAction<TLoadInput, { page: ILoadedContent<IPageDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision.optional(), kind: s.contentKind.optional() });
  }

  protected async run({ name, rev, kind = 'pages' }: TLoadInput) {
    const loaded = await this.content.load<unknown>(kind, name, rev);
    return { page: { ...loaded, doc: editedFormOf(kind, loaded.doc) } };
  }
}

type TDraftInput = { name: string; draftId: string } & IKindInput;

@DiServerAction(loadPageDraftToken)
class LoadPageDraftAction extends ContentAction<TDraftInput, { draft: ILoadedDraft<IPageDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  protected async run({ name, draftId, kind = 'pages' }: TDraftInput) {
    const loaded = await this.content.loadDraft<unknown>(kind, name, draftId);
    return { draft: { ...loaded, doc: editedFormOf(kind, loaded.doc) } };
  }
}

type TPageInput = { name: string; page: IPageDoc; preset?: boolean } & IKindInput;

@DiServerAction(createPageToken)
class CreatePageAction extends ContentAction<TPageInput & { scopeId: string }, { draftId: string; started?: TPageStart }> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/), name: s.entityName, page: s.pageDoc, preset: builder.boolean().optional(), kind: s.contentKind.optional() }) as unknown as ZodType<TPageInput & { scopeId: string }>;
  }

  // with `preset`, a page starts as the site's pages do (pagePreset.ts): its blocks go into the
  // site's page preset, or into its home page's frame
  protected async run({ name, page, scopeId, preset = false, kind = 'pages' }: TPageInput & { scopeId: string }) {
    const start = preset && kind === 'pages' ? await this.startOf() : null;
    const placed = start ? startedPage(start.blocks, page.children ?? []) : null;
    const made = placed?.started ? { ...page, children: placed.children } : page;
    const draftId = await this.content.create(kind, name, storedFormOf(kind, made), scopeId, kind === 'prefabs' ? 'unit' : undefined);
    return { draftId, ...(placed?.started ? { started: start!.from } : {}) };
  }

  /** what a new page of this site starts with: its preset, else its home page's frame; null — neither */
  private async startOf(): Promise<{ from: TPageStart; blocks: IBlueprintNodeDoc[] } | null> {
    const published = async (kind: ContentKind, name: string): Promise<IPageDoc | null> => {
      try {
        return editedFormOf(kind, (await this.content.load<unknown>(kind, name)).doc);
      } catch (e) {
        if (e instanceof ContentError) return null;
        throw e;
      }
    };
    const preset = await published('prefabs', PAGE_PRESET);
    if (preset) return { from: 'pagePreset', blocks: preset.children ?? [] };
    const home = await published('pages', 'home');
    const frame = home ? homeFrameOf(home.children ?? []) : [];
    return frame.length ? { from: 'home', blocks: frame } : null;
  }
}

type TSaveInput = { name: string; draftId: string; page: IPageDoc } & IKindInput;

@DiServerAction(savePageDraftToken)
class SavePageDraftAction extends ContentAction<TSaveInput, { warnings: string[] }> {
  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName,
      draftId: s.draftId,
      page: s.pageDoc,
      kind: s.contentKind.optional(),
    }) as unknown as ZodType<TSaveInput>;
  }

  // save is SOFT on referential integrity (a draft may be half-done, a module may not be built yet):
  // unknown references come back as warnings; publish is where they become errors. Concurrency is
  // NOT soft: a page whose seq does not follow the stored draft's comes back as CONFLICT.
  protected async run({ name, draftId, page, kind = 'pages' }: TSaveInput) {
    const warnings = kind === 'pages' && isEndpointDoc(page) ? endpointIssues(page) : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    await this.content.saveDraft(kind, name, draftId, storedFormOf(kind, page));
    return { warnings };
  }
}

type TCreateDraftInput = { name: string; fromRev?: number } & IKindInput;

@DiServerAction(createPageDraftToken)
class CreatePageDraftAction extends ContentAction<TCreateDraftInput, { draftId: string; page: IPageDoc }> {
  protected override readonly requireRead = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, fromRev: s.revision.optional(), kind: s.contentKind.optional() });
  }

  protected async run({ name, fromRev, kind = 'pages' }: TCreateDraftInput) {
    const { id, doc } = await this.content.createDraft(kind, name, fromRev);
    return { draftId: id, page: editedFormOf(kind, doc) };
  }
}

@DiServerAction(forkPageDraftToken)
class ForkPageDraftAction extends ContentAction<TPageInput, { draftId: string; page: IPageDoc }> {
  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc, kind: s.contentKind.optional() }) as unknown as ZodType<TPageInput>;
  }

  protected async run({ name, page, kind = 'pages' }: TPageInput) {
    const { id, doc } = await this.content.forkDraft(kind, name, storedFormOf(kind, page));
    return { draftId: id, page: editedFormOf(kind, doc) };
  }
}

type TPublishInput = TDraftInput & { title?: string };

@DiServerAction(publishPageToken)
class PublishPageAction extends ContentAction<TPublishInput, { live: number }> {
  protected override readonly permission = CONTENT_PUBLISH;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(PUBLISHER_TOKEN) private readonly publisher: Publisher) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional(), title: builder.string().max(80).optional() });
  }

  protected async run(input: TPublishInput) {
    return { live: await this.publisher.publish(this.schemas, input) };
  }
}

@DiServerAction(prefabTreesToken)
class PrefabTreesAction extends ContentAction<{ names: string[] }, { prefabs: IPrefabTree[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ names: builder.array(s.entityName).max(100) });
  }

  protected async run({ names }: { names: string[] }) {
    const loaded = await Promise.all([...new Set(names)].map(async (name): Promise<IPrefabTree | null> => {
      try {
        const { rev, doc } = await this.content.load<IPrefabDoc>('prefabs', name);
        return { name, rev, doc: prefabAsPage(doc) };
      } catch {
        return null; // not there, or never published: nothing to show for it
      }
    }));
    return { prefabs: loaded.filter((p): p is IPrefabTree => p !== null) };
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
class DiscardPageDraftAction extends ContentAction<TDraftInput, {}> {
  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  protected async run({ name, draftId, kind = 'pages' }: TDraftInput) {
    await this.content.discardDraft(kind, name, draftId);
    return {};
  }
}

type TNameInput = { name: string } & IKindInput;

@DiServerAction(deletePageToken)
class DeletePageAction extends ContentAction<TNameInput, {}> {
  protected override readonly permission = CONTENT_DELETE;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, kind: s.contentKind.optional() });
  }

  protected async run({ name, kind = 'pages' }: TNameInput) {
    await this.content.delete(kind, name);
    return {};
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

// DevContentTransport in `services` is the OPT-IN write capability:
// the editor is the trusted writer; a module without this line cannot resolve the transport.
export default defineServerSide({
  services: [
    DevContentTransport,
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
    ListComponentsAction,
    PaletteDraftsAction,
    PaletteRolesAction,
    Publisher,
    // the same work as an assistant's tools — what a site's MCP address offers (contentTools.ts)
    ...CONTENT_TOOLS,
  ],
});
