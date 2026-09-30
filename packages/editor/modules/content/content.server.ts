// The editor's content persistence server module: the real API behind the visual editor.
// Runs in a Worker Loader isolate; all disk access goes through the opt-in content transport to the
// provider. This module is the TRUSTED writer: it includes DevContentTransport in its
// services — that line IS the write capability (the framework blesses nothing by default).
import {
  ContentError,
  ContentRepository,
  ContentSchemas,
  ContentTransportError,
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  createContentSchemas,
  DevContentTransport,
  ICatalogEntry,
  IModuleDescriptor,
  IModuleTreeNodeDoc,
  ILoadedContent,
  ILoadedDraft,
  IPageDoc,
  IPrefabDoc,
  pageAsPrefab,
  prefabAsPage,
  publishedFormOf,
} from '@mosetta/content';
import type { ContentKind } from '@mosetta/content';
import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  IServerActionPayload,
  PROVIDER_ORIGIN_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { DiService, SingleDiToken } from '@mosetta/di';
import type { ZodType } from 'zod';
import { projectNamespaceOf, unitOf } from '@mosetta/content';
import type { IContentTransport } from '@mosetta/content';
import { CONFIG_PATH } from '@mosetta/content/paths';
import {
  ContentActionResult,
  createPageDraftToken,
  createPageToken,
  deletePageToken,
  discardPageDraftToken,
  forkPageDraftToken,
  IKindInput,
  IPageDraftListItem,
  IPageListEntry,
  IPrefabTree,
  listComponentsToken,
  listPagesToken,
  loadPageDraftToken,
  loadPageToken,
  prefabTreesToken,
  projectConfigToken,
  publishPageToken,
  savePageDraftToken,
} from './contentCommon';

// ---- catalog: the provider's public modules.json manifest ----

const CATALOG_TOKEN = new SingleDiToken<CatalogService>('EDITOR_CATALOG_TOKEN');

const facetKey = (d: IModuleDescriptor) => `${d.reference.namespace}/${d.reference.name}/${d.reference.version}`;

@DiService(CATALOG_TOKEN)
class CatalogService {
  private readonly base: string;

  private readonly fetchImpl: typeof fetch;

  constructor(
    @DiInject(PROVIDER_ORIGIN_TOKEN)
    providerOrigin: string,
  ) {
    this.base = providerOrigin.endsWith('/') ? providerOrigin : `${providerOrigin}/`;
    this.fetchImpl = fetch.bind(globalThis);
  }

  async descriptors(): Promise<IModuleDescriptor[]> {
    const res = await this.fetchImpl(`${this.base}modules.json`);
    if (!res.ok) throw new Error(`catalog fetch failed: ${res.status}`);
    return (await res.json()) as IModuleDescriptor[];
  }

  /** palette entries: requested types (default: components), each paired with its editor facet */
  async entries(types?: string[]): Promise<ICatalogEntry[]> {
    const all = await this.descriptors();
    const editors = new Set(all.filter((d) => d.reference.type === 'editor').map(facetKey));
    const wanted = new Set(types && types.length ? types : ['component']);
    return all
      .filter((d) => wanted.has(d.reference.type))
      .map((d) => ({ ...d, hasEditor: editors.has(facetKey(d)) }));
  }

  async knownReferences(): Promise<Set<string>> {
    return new Set((await this.descriptors()).map((d) => d.id));
  }
}

// ---- shared action machinery ----

function collectNodeReferences(node: IModuleTreeNodeDoc, into: Set<string>): void {
  into.add(node.reference);
  for (const child of node.children ?? []) collectNodeReferences(child, into);
}

function pageReferences(page: IPageDoc): string[] {
  const refs = new Set<string>();
  collectNodeReferences(page, refs);
  if (page.fallback) refs.add(page.fallback);
  return [...refs];
}

/**
 * A tree's references checked the way each kind exists: a module against the catalog; a live
 * PREFAB is content (the project's) or the distribution's and never in the catalog — a missing one
 * renders the node's children without it. Inside a prefab a prefab is refused: one level only.
 */
function referenceIssues(refs: readonly string[], known: ReadonlySet<string>, kind: ContentKind): string[] {
  return refs.flatMap((ref) => {
    if (unitOf(ref) !== null) return kind === 'prefabs' ? [`a prefab cannot hold a prefab: ${ref}`] : [];
    return known.has(ref) ? [] : [`unknown module reference: ${ref}`];
  });
}

/** the document as it is stored: a prefab edited in a page's shape goes back to being a prefab */
const storedFormOf = (kind: ContentKind, page: IPageDoc): unknown => (kind === 'prefabs' ? pageAsPrefab(page) : page);

/** the document as the editor edits it: a prefab in a page's shape */
const editedFormOf = (kind: ContentKind, doc: unknown): IPageDoc => (kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc);

class PublishValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`publish validation failed: ${issues.join('; ')}`);
  }
}

// Base for every content action: builds domain schemas from the injected zod builder and maps domain
// failures to structured results (the editor UI branches on `code`; transport 5xx stays for real bugs).
abstract class ContentAction<TIn extends {}, TOut extends {}> extends ServerAction<TIn, ContentActionResult<TOut>> {
  // set on every request: the glue invokes createSchema() BEFORE action(), so run() can deep-validate
  // stored documents (e.g. on publish) with the same injected zod the input was parsed with.
  protected schemas!: ContentSchemas;

  createSchema({ builder }: ICreateSchema): ZodType<TIn> {
    this.schemas = createContentSchemas(builder);
    return this.inputSchema(builder, this.schemas);
  }

  protected abstract inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas): ZodType<TIn>;

  protected abstract run(input: TIn): Promise<TOut>;

  async action({ input }: IServerActionPayload<TIn>): Promise<ContentActionResult<TOut>> {
    try {
      return { ok: true, ...(await this.run(input)) };
    } catch (e) {
      if (e instanceof ContentError) return { ok: false, code: e.code, message: e.message };
      if (e instanceof PublishValidationError) {
        return { ok: false, code: 'PUBLISH_VALIDATION', message: e.message, issues: e.issues };
      }
      if (e instanceof ContentTransportError) {
        return { ok: false, code: e.status === 409 ? 'IMMUTABLE' : 'TRANSPORT', message: e.message };
      }
      throw e; // unexpected → the glue's 500
    }
  }
}

// ---- pages and prefabs ----

@DiServerAction(listPagesToken)
class ListPagesAction extends ContentAction<IKindInput, { pages: IPageListEntry[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional() });
  }

  // The listing carries ROUTES: patterns are versioned with the documents, so the live revision
  // and every draft are opened for theirs. A doc that fails to load degrades to a null pattern —
  // the panel still lists the entity instead of the whole listing failing. A prefab has no route.
  protected async run({ kind = 'pages' }: IKindInput) {
    const entities = await this.content.list(kind);
    const pages: IPageListEntry[] = [];
    for (const entity of entities) {
      if (kind === 'prefabs') {
        pages.push({ name: entity.name, meta: entity.meta, drafts: entity.drafts.map((d) => ({ ...d, pattern: null })), livePattern: null });
        continue;
      }
      let livePattern: string | null = null;
      if (entity.meta.live != null) {
        livePattern = await this.patternOfRevision(entity.name);
      }
      const drafts: IPageDraftListItem[] = [];
      for (const draft of entity.drafts) {
        drafts.push({ ...draft, pattern: await this.patternOfDraft(entity.name, draft.id) });
      }
      pages.push({ name: entity.name, meta: entity.meta, drafts, livePattern });
    }
    return { pages };
  }

  private async patternOfRevision(name: string): Promise<string | null> {
    try {
      const { doc } = await this.content.load<IPageDoc>('pages', name);
      return typeof doc.pattern === 'string' ? doc.pattern : null;
    } catch {
      return null;
    }
  }

  private async patternOfDraft(name: string, draftId: string): Promise<string | null> {
    try {
      const { doc } = await this.content.loadDraft<IPageDoc>('pages', name, draftId);
      return typeof doc.pattern === 'string' ? doc.pattern : null;
    } catch {
      return null;
    }
  }
}

type TLoadInput = { name: string; rev?: number } & IKindInput;

@DiServerAction(loadPageToken)
class LoadPageAction extends ContentAction<TLoadInput, { page: ILoadedContent<IPageDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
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
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  protected async run({ name, draftId, kind = 'pages' }: TDraftInput) {
    const loaded = await this.content.loadDraft<unknown>(kind, name, draftId);
    return { draft: { ...loaded, doc: editedFormOf(kind, loaded.doc) } };
  }
}

type TPageInput = { name: string; page: IPageDoc } & IKindInput;

@DiServerAction(createPageToken)
class CreatePageAction extends ContentAction<TPageInput, { draftId: string }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc, kind: s.contentKind.optional() }) as unknown as ZodType<TPageInput>;
  }

  protected async run({ name, page, kind = 'pages' }: TPageInput) {
    return { draftId: await this.content.create(kind, name, storedFormOf(kind, page), kind === 'prefabs' ? 'unit' : undefined) };
  }
}

type TSaveInput = { name: string; draftId: string; page: IPageDoc } & IKindInput;

@DiServerAction(savePageDraftToken)
class SavePageDraftAction extends ContentAction<TSaveInput, { warnings: string[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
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
    const known = await this.catalog.knownReferences();
    const warnings = referenceIssues(pageReferences(page), known, kind);
    await this.content.saveDraft(kind, name, draftId, storedFormOf(kind, page));
    return { warnings };
  }
}

type TCreateDraftInput = { name: string; fromRev?: number } & IKindInput;

@DiServerAction(createPageDraftToken)
class CreatePageDraftAction extends ContentAction<TCreateDraftInput, { draftId: string; page: IPageDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc, kind: s.contentKind.optional() }) as unknown as ZodType<TPageInput>;
  }

  protected async run({ name, page, kind = 'pages' }: TPageInput) {
    const { id, doc } = await this.content.forkDraft(kind, name, storedFormOf(kind, page));
    return { draftId: id, page: editedFormOf(kind, doc) };
  }
}

@DiServerAction(publishPageToken)
class PublishPageAction extends ContentAction<TDraftInput, { live: number }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super();
  }

  /** a prefab of the project the page places must be published — a draft-only one would show nothing */
  private async unpublishedPrefabs(refs: readonly string[]): Promise<string[]> {
    const namespace = projectNamespaceOf(await this.transport.read(CONFIG_PATH).catch(() => null));
    const own = refs.map(unitOf).filter((unit) => unit !== null && unit.namespace === namespace);
    if (!own.length) return [];
    const live = new Set((await this.content.list('prefabs')).filter((e) => e.meta.live != null).map((e) => e.name));
    return own.filter((unit) => !live.has(unit!.name)).map((unit) => `the prefab ${unit!.name} is not published`);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId, kind: s.contentKind.optional() });
  }

  // publish is STRICT: what would go live must re-validate against the schema (the draft may have
  // been hand-edited on disk), every reference must exist in the catalog, and a page's route
  // pattern must be unique among the OTHER live pages. Validated in its PUBLISHED form: the working
  // fields (undo stacks, seq, …) are stripped by the publish itself.
  protected async run({ name, draftId, kind = 'pages' }: TDraftInput) {
    const { doc: stored } = await this.content.loadDraft<object>(kind, name, draftId);
    const doc = publishedFormOf(stored);
    const issues: string[] = [];

    const shape = (kind === 'prefabs' ? this.schemas.prefabDoc : this.schemas.pageDoc).safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const known = await this.catalog.knownReferences();
    const refs = pageReferences(editedFormOf(kind, doc));
    issues.push(...referenceIssues(refs, known, kind));

    if (kind === 'pages') {
      issues.push(...await this.unpublishedPrefabs(refs));
      const pattern = (doc as IPageDoc).pattern;
      for (const other of await this.content.list('pages')) {
        if (other.name === name || other.meta.live == null) continue;
        const live = await this.content.load<IPageDoc>('pages', other.name, other.meta.live);
        if (live.doc.pattern === pattern) issues.push(`pattern ${pattern} is already live on page ${other.name}`);
      }
    }

    if (issues.length) throw new PublishValidationError(issues);
    return { live: await this.content.publish(kind, name, draftId) };
  }
}

@DiServerAction(prefabTreesToken)
class PrefabTreesAction extends ContentAction<{ names: string[] }, { prefabs: IPrefabTree[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ names: builder.array(s.entityName).max(100) });
  }

  protected async run({ names }: { names: string[] }) {
    const prefabs: IPrefabTree[] = [];
    for (const name of new Set(names)) {
      try {
        const { rev, doc } = await this.content.load<IPrefabDoc>('prefabs', name);
        prefabs.push({ name, rev, doc: prefabAsPage(doc) });
      } catch {
        // not there, or never published: nothing to show for it
      }
    }
    return { prefabs };
  }
}

/** the project's content config as it is — a project-wide block (i18n) reads its languages */
@DiServerAction(projectConfigToken)
class ProjectConfigAction extends ContentAction<{}, { config: Record<string, unknown> }> {
  constructor(@DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    const config = await this.transport.read(CONFIG_PATH).catch(() => null);
    return { config: config && typeof config === 'object' && !Array.isArray(config) ? config as Record<string, unknown> : {} };
  }
}

@DiServerAction(discardPageDraftToken)
class DiscardPageDraftAction extends ContentAction<TDraftInput, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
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
class ListComponentsAction extends ContentAction<{ types?: string[] }, { components: ICatalogEntry[] }> {
  constructor(@DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({ types: builder.array(builder.string()).optional() });
  }

  protected async run({ types }: { types?: string[] }) {
    return { components: await this.catalog.entries(types) };
  }
}

// DevContentTransport in `services` is the OPT-IN write capability:
// the editor is the trusted writer; a module without this line cannot resolve the transport.
export default defineServerActionsModule({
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
    PrefabTreesAction,
    DiscardPageDraftAction,
    DeletePageAction,
    ListComponentsAction,
  ],
});
