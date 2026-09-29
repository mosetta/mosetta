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
  PrefabType,
  publishedFormOf,
} from '@distrojs/content';
import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  IServerActionPayload,
  PROVIDER_ORIGIN_TOKEN,
  PROVIDERS_TOKEN,
  ServerAction,
} from '@distrojs/server-action/server';
import { DiService, SingleDiToken } from '@distrojs/di';
import type { ZodType } from 'zod';
import { ProviderManager, publicBaseOf } from '@distrojs/provider';
import type { IProvider } from '@distrojs/provider';
import { decodeBase64, isAllowedMediaType, MAX_MEDIA_BYTES, mediaObjectKey, unitOf } from '@distrojs/content';
import type { IContentTransport } from '@distrojs/content';
import { CONFIG_PATH } from '@distrojs/content/paths';
import {
  ContentActionResult,
  createPageDraftToken,
  createPageToken,
  createPrefabDraftToken,
  createPrefabToken,
  deletePageToken,
  uploadMediaToken,
  deletePrefabToken,
  discardPageDraftToken,
  discardPrefabDraftToken,
  forkPageDraftToken,
  forkPrefabDraftToken,
  IPageDraftListItem,
  IPageListEntry,
  listComponentsToken,
  listPagesToken,
  listPrefabsToken,
  projectConfigToken,
  loadPageDraftToken,
  loadPageToken,
  loadPrefabDraftToken,
  loadPrefabToken,
  publishPageToken,
  publishPrefabToken,
  savePageDraftToken,
  savePrefabDraftToken,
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
 * A page's references checked the way each kind exists: a module against the catalog, an
 * embedded LAYOUT (a unit reference) against the published pages — a layout is content, it is
 * never in the catalog. A distribution's PREFAB is the code's business: a missing one renders the
 * node's children without it, like an unpublished layout.
 */
function referenceIssues(refs: readonly string[], known: ReadonlySet<string>, livePages: ReadonlySet<string>): string[] {
  return refs.flatMap((ref) => {
    const unit = unitOf(ref);
    if (unit?.source === 'prefabs') return [];
    if (unit !== null) return livePages.has(unit.name) ? [] : [`layout ${unit.name} is not published`];
    return known.has(ref) ? [] : [`unknown module reference: ${ref}`];
  });
}

function prefabReferences(prefab: IPrefabDoc): string[] {
  const refs = new Set<string>();
  collectNodeReferences(prefab.root, refs);
  return [...refs];
}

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

// ---- pages ----

@DiServerAction(listPagesToken)
class ListPagesAction extends ContentAction<{}, { pages: IPageListEntry[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  // The listing carries ROUTES: patterns are versioned with the documents, so the live revision
  // and every draft are opened for theirs. A doc that fails to load degrades to a null pattern —
  // the panel still lists the entity instead of the whole listing failing.
  protected async run() {
    const entities = await this.content.list('pages');
    const pages: IPageListEntry[] = [];
    for (const entity of entities) {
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

@DiServerAction(loadPageToken)
class LoadPageAction extends ContentAction<{ name: string; rev?: number }, { page: ILoadedContent<IPageDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision.optional() });
  }

  protected async run({ name, rev }: { name: string; rev?: number }) {
    return { page: await this.content.load<IPageDoc>('pages', name, rev) };
  }
}

@DiServerAction(loadPageDraftToken)
class LoadPageDraftAction extends ContentAction<{ name: string; draftId: string }, { draft: ILoadedDraft<IPageDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  protected async run({ name, draftId }: { name: string; draftId: string }) {
    return { draft: await this.content.loadDraft<IPageDoc>('pages', name, draftId) };
  }
}

@DiServerAction(createPageToken)
class CreatePageAction extends ContentAction<{ name: string; page: IPageDoc }, { draftId: string }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc }) as unknown as ZodType<{ name: string; page: IPageDoc }>;
  }

  protected async run({ name, page }: { name: string; page: IPageDoc }) {
    return { draftId: await this.content.create('pages', name, page) };
  }
}

@DiServerAction(savePageDraftToken)
class SavePageDraftAction extends ContentAction<{ name: string; draftId: string; page: IPageDoc }, { warnings: string[] }> {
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
    }) as unknown as ZodType<{ name: string; draftId: string; page: IPageDoc }>;
  }

  // save is SOFT on referential integrity (a draft may be half-done, a module may not be built yet):
  // unknown references come back as warnings; publish is where they become errors. Concurrency is
  // NOT soft: a page whose seq does not follow the stored draft's comes back as CONFLICT.
  protected async run({ name, draftId, page }: { name: string; draftId: string; page: IPageDoc }) {
    const known = await this.catalog.knownReferences();
    const livePages = new Set((await this.content.list('pages')).filter((p) => p.meta.live != null).map((p) => p.name));
    const warnings = referenceIssues(pageReferences(page), known, livePages);
    await this.content.saveDraft('pages', name, draftId, page);
    return { warnings };
  }
}

@DiServerAction(createPageDraftToken)
class CreatePageDraftAction extends ContentAction<{ name: string; fromRev?: number }, { draftId: string; page: IPageDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, fromRev: s.revision.optional() });
  }

  protected async run({ name, fromRev }: { name: string; fromRev?: number }) {
    const { id, doc } = await this.content.createDraft('pages', name, fromRev);
    return { draftId: id, page: doc as IPageDoc };
  }
}

@DiServerAction(forkPageDraftToken)
class ForkPageDraftAction extends ContentAction<{ name: string; page: IPageDoc }, { draftId: string; page: IPageDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc }) as unknown as ZodType<{ name: string; page: IPageDoc }>;
  }

  protected async run({ name, page }: { name: string; page: IPageDoc }) {
    const { id, doc } = await this.content.forkDraft('pages', name, page);
    return { draftId: id, page: doc as IPageDoc };
  }
}

@DiServerAction(publishPageToken)
class PublishPageAction extends ContentAction<{ name: string; draftId: string }, { live: number }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  // publish is STRICT: what would go live must re-validate against the schema (the draft may have
  // been hand-edited on disk), every reference must exist in the catalog, and the route pattern must
  // be unique among the OTHER live pages. Validated in its PUBLISHED form: the working fields
  // (undo stacks, seq, …) are stripped by the publish itself.
  protected async run({ name, draftId }: { name: string; draftId: string }) {
    const { doc: stored } = await this.content.loadDraft<IPageDoc>('pages', name, draftId);
    const doc = publishedFormOf(stored);
    const issues: string[] = [];

    const shape = this.schemas.pageDoc.safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const known = await this.catalog.knownReferences();
    const pages = await this.content.list('pages');
    issues.push(...referenceIssues(pageReferences(doc), known, new Set(pages.filter((p) => p.meta.live != null).map((p) => p.name))));

    for (const other of pages) {
      if (other.name === name || other.meta.live == null) continue;
      const live = await this.content.load<IPageDoc>('pages', other.name, other.meta.live);
      if (live.doc.pattern === doc.pattern) {
        issues.push(`pattern ${doc.pattern} is already live on page ${other.name}`);
      }
    }

    if (issues.length) throw new PublishValidationError(issues);
    return { live: await this.content.publish('pages', name, draftId) };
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
class DiscardPageDraftAction extends ContentAction<{ name: string; draftId: string }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  protected async run({ name, draftId }: { name: string; draftId: string }) {
    await this.content.discardDraft('pages', name, draftId);
    return {};
  }
}

@DiServerAction(deletePageToken)
class DeletePageAction extends ContentAction<{ name: string }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName });
  }

  protected async run({ name }: { name: string }) {
    await this.content.delete('pages', name);
    return {};
  }
}

// ---- media ----

// The upload lands in the PUBLIC store (the CDN folder): the picture is a public asset. The
// picker is the same one the transport uses — whichever provider can `put` public code; the URL
// is the browser-reachable public base plus the key, exactly what an Image block's `src` wants.
@DiServerAction(uploadMediaToken)
class UploadMediaAction extends ContentAction<{ name: string; type: string; data: string }, { url: string; key: string }> {
  constructor(
    @DiInject(PROVIDERS_TOKEN) private readonly providers: readonly IProvider[],
    @DiInject(PROVIDER_ORIGIN_TOKEN) private readonly providerOrigin: string,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({
      name: builder.string().min(1).max(200),
      type: builder.string().min(1).max(100),
      // base64 of at most MAX_MEDIA_BYTES bytes (4/3 expansion, a little slack for padding)
      data: builder.string().min(1).max(Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 4),
    });
  }

  protected async run({ name, type, data }: { name: string; type: string; data: string }) {
    if (!isAllowedMediaType(type)) throw new ContentError('MEDIA', `media: unsupported type ${type}`);
    const bytes = decodeBase64(data);
    if (bytes.length > MAX_MEDIA_BYTES) throw new ContentError('MEDIA', `media: ${bytes.length} bytes is over the ${MAX_MEDIA_BYTES} limit`);
    // the project's media store when it has one (a project on the platform's shared distribution),
    // else the public-code store (a project that owns its distribution)
    const manager = new ProviderManager(this.providers);
    const media = manager.pick('media', 'put');
    const handle = media ?? manager.pick('public-code', 'put');
    if (!handle) throw new ContentTransportError(501, 'media: no public store accepts uploads');
    const key = mediaObjectKey(name, type);
    // the key is unique by construction — the object may live in caches forever
    const res = await handle.put(key, bytes, { contentType: type, cacheControl: 'public, max-age=31536000, immutable' });
    if (!res.ok) throw new ContentTransportError(res.status, `media: put ${key} failed: ${res.status} ${await res.text()}`);
    await res.arrayBuffer();
    const mediaWeb = this.providers.find((p) => p.store === 'media' && p.connector.transport === 'web');
    const base = (media && mediaWeb?.connector.transport === 'web' ? mediaWeb.connector.url : '')
      || publicBaseOf(this.providers) || this.providerOrigin;
    return { url: `${base.endsWith('/') ? base : `${base}/`}${key}`, key };
  }
}

// ---- prefabs ----

@DiServerAction(listPrefabsToken)
class ListPrefabsAction extends ContentAction<{}, { prefabs: Awaited<ReturnType<ContentRepository['list']>> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    return { prefabs: await this.content.list('prefabs') };
  }
}

@DiServerAction(loadPrefabToken)
class LoadPrefabAction extends ContentAction<{ name: string; rev?: number }, { prefab: ILoadedContent<IPrefabDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision.optional() });
  }

  protected async run({ name, rev }: { name: string; rev?: number }) {
    return { prefab: await this.content.load<IPrefabDoc>('prefabs', name, rev) };
  }
}

@DiServerAction(loadPrefabDraftToken)
class LoadPrefabDraftAction extends ContentAction<{ name: string; draftId: string }, { draft: ILoadedDraft<IPrefabDoc> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  protected async run({ name, draftId }: { name: string; draftId: string }) {
    return { draft: await this.content.loadDraft<IPrefabDoc>('prefabs', name, draftId) };
  }
}

@DiServerAction(createPrefabToken)
class CreatePrefabAction extends ContentAction<{ name: string; type: PrefabType; prefab: IPrefabDoc }, { draftId: string }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName,
      type: s.prefabType,
      prefab: s.prefabDoc,
    }) as unknown as ZodType<{ name: string; type: PrefabType; prefab: IPrefabDoc }>;
  }

  protected async run({ name, type, prefab }: { name: string; type: PrefabType; prefab: IPrefabDoc }) {
    return { draftId: await this.content.create('prefabs', name, prefab, type) };
  }
}

@DiServerAction(savePrefabDraftToken)
class SavePrefabDraftAction extends ContentAction<{ name: string; draftId: string; prefab: IPrefabDoc }, { warnings: string[] }> {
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
      prefab: s.prefabDoc,
    }) as unknown as ZodType<{ name: string; draftId: string; prefab: IPrefabDoc }>;
  }

  protected async run({ name, draftId, prefab }: { name: string; draftId: string; prefab: IPrefabDoc }) {
    const known = await this.catalog.knownReferences();
    const warnings = prefabReferences(prefab)
      .filter((r) => !known.has(r))
      .map((r) => `unknown module reference: ${r}`);
    await this.content.saveDraft('prefabs', name, draftId, prefab);
    return { warnings };
  }
}

@DiServerAction(createPrefabDraftToken)
class CreatePrefabDraftAction extends ContentAction<{ name: string; fromRev?: number }, { draftId: string; prefab: IPrefabDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, fromRev: s.revision.optional() });
  }

  protected async run({ name, fromRev }: { name: string; fromRev?: number }) {
    const { id, doc } = await this.content.createDraft('prefabs', name, fromRev);
    return { draftId: id, prefab: doc as IPrefabDoc };
  }
}

@DiServerAction(forkPrefabDraftToken)
class ForkPrefabDraftAction extends ContentAction<{ name: string; prefab: IPrefabDoc }, { draftId: string; prefab: IPrefabDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, prefab: s.prefabDoc }) as unknown as ZodType<{ name: string; prefab: IPrefabDoc }>;
  }

  protected async run({ name, prefab }: { name: string; prefab: IPrefabDoc }) {
    const { id, doc } = await this.content.forkDraft('prefabs', name, prefab);
    return { draftId: id, prefab: doc as IPrefabDoc };
  }
}

@DiServerAction(publishPrefabToken)
class PublishPrefabAction extends ContentAction<{ name: string; draftId: string }, { live: number }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  protected async run({ name, draftId }: { name: string; draftId: string }) {
    const { doc: stored } = await this.content.loadDraft<IPrefabDoc>('prefabs', name, draftId);
    const doc = publishedFormOf(stored);
    const issues: string[] = [];

    const shape = this.schemas.prefabDoc.safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const known = await this.catalog.knownReferences();
    issues.push(...prefabReferences(doc).filter((r) => !known.has(r)).map((r) => `unknown module reference: ${r}`));

    if (issues.length) throw new PublishValidationError(issues);
    return { live: await this.content.publish('prefabs', name, draftId) };
  }
}

@DiServerAction(discardPrefabDraftToken)
class DiscardPrefabDraftAction extends ContentAction<{ name: string; draftId: string }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, draftId: s.draftId });
  }

  protected async run({ name, draftId }: { name: string; draftId: string }) {
    await this.content.discardDraft('prefabs', name, draftId);
    return {};
  }
}

@DiServerAction(deletePrefabToken)
class DeletePrefabAction extends ContentAction<{ name: string }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName });
  }

  protected async run({ name }: { name: string }) {
    await this.content.delete('prefabs', name);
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
    DiscardPageDraftAction,
    DeletePageAction,
    UploadMediaAction,
    ListPrefabsAction,
    LoadPrefabAction,
    LoadPrefabDraftAction,
    CreatePrefabAction,
    SavePrefabDraftAction,
    CreatePrefabDraftAction,
    ForkPrefabDraftAction,
    PublishPrefabAction,
    DiscardPrefabDraftAction,
    DeletePrefabAction,
    ListComponentsAction,
  ],
});
