// Read, catalog, reuse, config, and refresh server actions for the editor content module.
import {
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_REUSE_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  ContentError,
  ContentRepository,
  TContentSchemas,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
  ManagedContentSnapshot,
  prefabAsPage,
} from '@mosetta/content';
import type { IContentMutationTarget, IContentReusePort, IContentTransport } from '@mosetta/content';
import { CONFIG_PATH, draftPath } from '@mosetta/content/paths';
import { DiInject, DiServerAction, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, CONTENT_PUBLISH, ContentAction, editedFormOf } from './contentBase';
import {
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
  publishedPrefabsToken,
  refreshLiveSiteToken,
} from './contentCommon';

type TLoadInput = { name: string; rev?: number } & IKindInput;
type TDraftInput = { name: string; draftId: string } & IKindInput;

/** Lists readable pages or prefabs along with live and draft route patterns. */
/** @action-case editor.content.list-pages [auth,validation,happy,error,e2e] — List readable pages or prefabs with live and draft routes */
@DiServerAction(listPagesToken)
export class ListPagesAction extends ContentAction<IKindInput & { scopeId?: string }, { pages: IPageListEntry[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<IKindInput & { scopeId?: string }> {
    return builder.object({ kind: s.contentKind.optional(), scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional() });
  }

  private visible(entry: { meta: IPageListEntry['meta'] }, scopeId: string | undefined): boolean {
    return (scopeId === undefined || entry.meta.scopeId === scopeId) && this.readable(entry.meta);
  }

  protected async run({ kind = 'pages', scopeId }: IKindInput & { scopeId?: string }): Promise<{ pages: IPageListEntry[] }> {
    // Managed hosts synthesize this read from the SQL manifest. Standalone and older hosts
    // return 404 for the virtual key and retain their existing content transport.
    const projected = await this.transport.read(`_workbench/${kind}.json`) as { pages: IPageListEntry[] } | null;
    if (projected !== null) {
      return { pages: projected.pages.filter((entry) => this.visible(entry, scopeId)) };
    }

    const snapshot = new ManagedContentSnapshot(this.transport);
    const content = new ContentRepository(snapshot);
    const [entities, live] = await Promise.all([
      content.list(kind),
      kind === 'pages' ? content.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    const pages: IPageListEntry[] = entities
      .filter((entity) => this.visible(entity, scopeId))
      .map((entity) => ({
        name: entity.name,
        target: snapshot.target(kind, entity.name),
        meta: entity.meta,
        drafts: entity.drafts.map(({ pattern, ...draft }): IPageDraftListItem => ({ ...draft, pattern: kind === 'pages' ? pattern ?? null : null })),
        livePattern: kind === 'pages' && entity.meta.live != null ? live.get(entity.name) ?? null : null,
      }));
    return { pages };
  }
}

/** Loads a published revision of a page or prefab into its edited form. */
/** @action-case editor.content.load-page [auth,validation,happy,error,e2e] — Load a published page or prefab revision into edited form */
@DiServerAction(loadPageToken)
export class LoadPageAction extends ContentAction<TLoadInput, { page: ILoadedContent<IPageDoc>; target: IContentMutationTarget }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TLoadInput> {
    return builder.object({ name: s.entityName, rev: s.revision.optional(), kind: s.contentKind.optional() });
  }

  protected async run({ name, rev, kind = 'pages' }: TLoadInput): Promise<{ page: ILoadedContent<IPageDoc>; target: IContentMutationTarget }> {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const loaded = await new ContentRepository(snapshot).load<unknown>(kind, name, rev);
    return { page: { ...loaded, doc: editedFormOf(kind, loaded.doc) }, target: snapshot.target(kind, name) };
  }
}

/** Loads a single draft of a page or prefab into its edited form. */
/** @action-case editor.content.load-page-draft [auth,validation,happy,error] — Load a single page or prefab draft into edited form */
@DiServerAction(loadPageDraftToken)
export class LoadPageDraftAction extends ContentAction<TDraftInput, { draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TDraftInput> {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  protected async run({ name, draftId, kind = 'pages' }: TDraftInput): Promise<{ draft: ILoadedDraft<IPageDoc>; target: IContentMutationTarget }> {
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

/** Lists published project prefabs available for reuse across pages. */
/** @action-case editor.content.published-prefabs [auth,validation,happy,error,e2e] — List published project prefabs available for reuse */
@DiServerAction(publishedPrefabsToken)
export class PublishedPrefabsAction extends ContentAction<{}, { namespace: string | null; prefabs: readonly { name: string; rev: number }[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected run(): Promise<{ namespace: string | null; prefabs: readonly { name: string; rev: number }[] }> {
    return this.reuse.publishedPrefabs({});
  }
}

/** Loads published prefab trees for palette previews, read-only outlines, and open fields. */
/** @action-case editor.content.prefab-trees [auth,validation,happy,error] — Load published prefab trees for previews and open fields */
@DiServerAction(prefabTreesToken)
export class PrefabTreesAction extends ContentAction<{ names: string[] }, { prefabs: IPrefabTree[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<{ names: string[] }> {
    return builder.object({ names: builder.array(schemas.entityName).max(100) });
  }

  protected async run({ names }: { names: string[] }): Promise<{ prefabs: IPrefabTree[] }> {
    const result = await this.reuse.publishedPrefabs({ names });
    return { prefabs: result.prefabs.flatMap(({ name, rev, doc }): IPrefabTree[] => (doc ? [{ name, rev, doc: prefabAsPage(doc) }] : [])) };
  }
}

/** Reads the project's content configuration (config.json) for project-wide tiles. */
/** @action-case editor.content.project-config [auth,validation,happy,error] — Read project content configuration for project-wide tiles */
@DiServerAction(projectConfigToken)
export class ProjectConfigAction extends ContentAction<{}, { config: Record<string, unknown> }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ config: Record<string, unknown> }> {
    const config = await this.transport.read(CONFIG_PATH).catch(() => null);
    return { config: config && typeof config === 'object' && !Array.isArray(config) ? config as Record<string, unknown> : {} };
  }
}

/** Forces readers to reload live site content after out-of-band store edits. */
/** @action-case editor.content.refresh-live-site [auth,validation,happy,error] — Refresh live site content after out-of-band edits */
@DiServerAction(refreshLiveSiteToken)
export class RefreshLiveSiteAction extends ContentAction<{}, { refreshed: boolean }> {
  protected override readonly projectWide = true;

  protected override readonly permission = CONTENT_PUBLISH;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ refreshed: boolean }> {
    return { refreshed: await this.content.refreshLiveSite() };
  }
}

/** Lists catalog components, distributions, and library prefabs for the editor palette. */
/** @action-case editor.content.list-components [auth,validation,happy,error,e2e] — List catalog components, distributions, and library prefabs */
@DiServerAction(listComponentsToken)
export class ListComponentsAction extends ContentAction<{ types?: string[]; refs?: string[] }, { components: ICatalogEntry[]; distributions: IDistributionEntry[]; prefabs: ILibraryPrefabEntry[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{ types?: string[]; refs?: string[] }> {
    return builder.object({ types: builder.array(builder.string()).optional(), refs: builder.array(builder.string()).optional() });
  }

  protected async run({ types, refs }: { types?: string[]; refs?: string[] }): Promise<{ components: ICatalogEntry[]; distributions: IDistributionEntry[]; prefabs: ILibraryPrefabEntry[] }> {
    const [components, distributions, prefabs] = await Promise.all([
      this.catalog.entries(types, refs),
      this.catalog.distributions(),
      this.catalog.libraryPrefabs(),
    ]);
    return { components, distributions, prefabs };
  }
}

/** Lists catalog palettes that declare workbench roles. */
/** @action-case editor.content.palette-roles [auth,validation,happy,error,e2e] — List catalog palettes declaring workbench roles */
@DiServerAction(paletteRolesToken)
export class PaletteRolesAction extends ContentAction<{}, { palettes: IPaletteRoles[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ palettes: IPaletteRoles[] }> {
    return { palettes: await this.catalog.roles() };
  }
}

/** Lists draft builds published by the site's tile palettes. */
/** @action-case editor.content.palette-drafts [auth,validation,happy,error] — List draft builds published by tile palettes */
@DiServerAction(paletteDraftsToken)
export class PaletteDraftsAction extends ContentAction<{}, { palettes: IPaletteDrafts[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ palettes: IPaletteDrafts[] }> {
    return { palettes: await this.catalog.drafts() };
  }
}

export const CONTENT_READ_ACTIONS = [
  PublishedPrefabsAction,
  ListPagesAction,
  LoadPageAction,
  LoadPageDraftAction,
  ProjectConfigAction,
  RefreshLiveSiteAction,
  PrefabTreesAction,
  ListComponentsAction,
  PaletteDraftsAction,
  PaletteRolesAction,
];
