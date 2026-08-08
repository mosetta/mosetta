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
  createContentSchemas,
  DevContentTransport,
  ICatalogEntry,
  IModuleDescriptor,
  IModuleTreeNodeDoc,
  ILoadedContent,
  IPageDoc,
  IPrefabDoc,
  PrefabType,
} from '@distrojs/content';
import {
  DiInject,
  DiServerAction,
  defineServerActionsModule,
  ICreateSchema,
  IServerActionPayload,
  PROVIDER_ORIGIN_TOKEN,
  ServerAction,
} from '@distrojs/server-action/server';
import { DiService, SingleDiToken } from '@distrojs/di';
import type { ZodType } from 'zod';
import {
  ContentActionResult,
  createPageDraftToken,
  createPageToken,
  createPrefabDraftToken,
  createPrefabToken,
  deletePageToken,
  deletePrefabToken,
  discardPageDraftToken,
  discardPrefabDraftToken,
  listComponentsToken,
  listPagesToken,
  listPrefabsToken,
  loadPageToken,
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
class ListPagesAction extends ContentAction<{}, { pages: Awaited<ReturnType<ContentRepository['list']>> }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    return { pages: await this.content.list('pages') };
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

@DiServerAction(createPageToken)
class CreatePageAction extends ContentAction<{ name: string; page: IPageDoc }, { rev: number }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, page: s.pageDoc }) as unknown as ZodType<{ name: string; page: IPageDoc }>;
  }

  protected async run({ name, page }: { name: string; page: IPageDoc }) {
    return { rev: await this.content.create('pages', name, page) };
  }
}

@DiServerAction(savePageDraftToken)
class SavePageDraftAction extends ContentAction<{ name: string; rev: number; page: IPageDoc }, { warnings: string[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName,
      rev: s.revision,
      page: s.pageDoc,
    }) as unknown as ZodType<{ name: string; rev: number; page: IPageDoc }>;
  }

  // save is SOFT on referential integrity (a draft may be half-done, a module may not be built yet):
  // unknown references come back as warnings; publish is where they become errors.
  protected async run({ name, rev, page }: { name: string; rev: number; page: IPageDoc }) {
    const known = await this.catalog.knownReferences();
    const warnings = pageReferences(page)
      .filter((r) => !known.has(r))
      .map((r) => `unknown module reference: ${r}`);
    await this.content.saveDraft('pages', name, rev, page);
    return { warnings };
  }
}

@DiServerAction(createPageDraftToken)
class CreatePageDraftAction extends ContentAction<{ name: string; fromRev?: number }, { rev: number; page: IPageDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, fromRev: s.revision.optional() });
  }

  protected async run({ name, fromRev }: { name: string; fromRev?: number }) {
    const { rev, doc } = await this.content.createDraft('pages', name, fromRev);
    return { rev, page: doc as IPageDoc };
  }
}

@DiServerAction(publishPageToken)
class PublishPageAction extends ContentAction<{ name: string; rev: number }, { live: number }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision });
  }

  // publish is STRICT: the stored doc must re-validate against the schema (it may have
  // been hand-edited on disk), every reference must exist in the catalog, and the route pattern must
  // be unique among the OTHER live pages.
  protected async run({ name, rev }: { name: string; rev: number }) {
    const { doc: stored } = await this.content.load<IPageDoc>('pages', name, rev);
    // the draft's history and redo list are working memory, not content: what goes live (and gets
    // validated) is the page without them — a published revision starts every future draft clean
    const { history, redo, ...doc } = stored;
    const issues: string[] = [];

    const shape = this.schemas.pageDoc.safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const known = await this.catalog.knownReferences();
    issues.push(...pageReferences(doc).filter((r) => !known.has(r)).map((r) => `unknown module reference: ${r}`));

    for (const other of await this.content.list('pages')) {
      if (other.name === name || other.meta.live == null) continue;
      const live = await this.content.load<IPageDoc>('pages', other.name, other.meta.live);
      if (live.doc.pattern === doc.pattern) {
        issues.push(`pattern ${doc.pattern} is already live on page ${other.name}`);
      }
    }

    if (issues.length) throw new PublishValidationError(issues);
    // strip while the revision is still a draft — one write later and it is immutable
    if (history || redo) await this.content.saveDraft('pages', name, rev, doc);
    await this.content.publish('pages', name, rev);
    return { live: rev };
  }
}

@DiServerAction(discardPageDraftToken)
class DiscardPageDraftAction extends ContentAction<{ name: string; rev: number }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision });
  }

  protected async run({ name, rev }: { name: string; rev: number }) {
    await this.content.discardDraft('pages', name, rev);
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

@DiServerAction(createPrefabToken)
class CreatePrefabAction extends ContentAction<{ name: string; type: PrefabType; prefab: IPrefabDoc }, { rev: number }> {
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
    return { rev: await this.content.create('prefabs', name, prefab, type) };
  }
}

@DiServerAction(savePrefabDraftToken)
class SavePrefabDraftAction extends ContentAction<{ name: string; rev: number; prefab: IPrefabDoc }, { warnings: string[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName,
      rev: s.revision,
      prefab: s.prefabDoc,
    }) as unknown as ZodType<{ name: string; rev: number; prefab: IPrefabDoc }>;
  }

  protected async run({ name, rev, prefab }: { name: string; rev: number; prefab: IPrefabDoc }) {
    const known = await this.catalog.knownReferences();
    const warnings = prefabReferences(prefab)
      .filter((r) => !known.has(r))
      .map((r) => `unknown module reference: ${r}`);
    await this.content.saveDraft('prefabs', name, rev, prefab);
    return { warnings };
  }
}

@DiServerAction(createPrefabDraftToken)
class CreatePrefabDraftAction extends ContentAction<{ name: string; fromRev?: number }, { rev: number; prefab: IPrefabDoc }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, fromRev: s.revision.optional() });
  }

  protected async run({ name, fromRev }: { name: string; fromRev?: number }) {
    const { rev, doc } = await this.content.createDraft('prefabs', name, fromRev);
    return { rev, prefab: doc as IPrefabDoc };
  }
}

@DiServerAction(publishPrefabToken)
class PublishPrefabAction extends ContentAction<{ name: string; rev: number }, { live: number }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision });
  }

  protected async run({ name, rev }: { name: string; rev: number }) {
    const { doc } = await this.content.load<IPrefabDoc>('prefabs', name, rev);
    const issues: string[] = [];

    const shape = this.schemas.prefabDoc.safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const known = await this.catalog.knownReferences();
    issues.push(...prefabReferences(doc).filter((r) => !known.has(r)).map((r) => `unknown module reference: ${r}`));

    if (issues.length) throw new PublishValidationError(issues);
    await this.content.publish('prefabs', name, rev);
    return { live: rev };
  }
}

@DiServerAction(discardPrefabDraftToken)
class DiscardPrefabDraftAction extends ContentAction<{ name: string; rev: number }, {}> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ name: s.entityName, rev: s.revision });
  }

  protected async run({ name, rev }: { name: string; rev: number }) {
    await this.content.discardDraft('prefabs', name, rev);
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
    CreatePageAction,
    SavePageDraftAction,
    CreatePageDraftAction,
    PublishPageAction,
    DiscardPageDraftAction,
    DeletePageAction,
    ListPrefabsAction,
    LoadPrefabAction,
    CreatePrefabAction,
    SavePrefabDraftAction,
    CreatePrefabDraftAction,
    PublishPrefabAction,
    DiscardPrefabDraftAction,
    DeletePrefabAction,
    ListComponentsAction,
  ],
});
