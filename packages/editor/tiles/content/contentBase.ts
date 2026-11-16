import type { ICaller } from '@mosetta/server-action/core';
import type { AccessPolicy } from '@mosetta/server-action/access';
// What every action of the editor's content module stands on: the site's catalog (CatalogService),
// the checks a page passes to go live (Publisher), and the action base — editors only, domain
// failures as structured results. The actions themselves: content.server.ts (the editor's own) and
// contentTools.ts (the same work as an assistant's tools).
import {
  ContentError,
  ContentRepository,
  ContentSchemas,
  ContentTransportError,
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  compareVersions,
  createContentSchemas,
  ICatalogEntry,
  IDistributionEntry,
  ILibraryPrefabEntry,
  IModuleDescriptor,
  IBlueprintNodeDoc,
  IPageDoc,
  IPrefabDoc,
  pageAsPrefab,
  prefabAsPage,
  prefabReference,
  publishedFormOf,
} from '@mosetta/content';
import type { ContentKind, IContentTransport, IContentMeta } from '@mosetta/content';
import { DiInject, ICreateSchema, IServerActionPayload, ServerAction, TILE_HOSTS_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess, ITileHostBase } from '@mosetta/server-action/server';
import { ProjectAccess } from '@mosetta/server-action/access';
import { mergeTileHosts } from '@mosetta/core';
import { DiService, SingleDiToken } from '@mosetta/di';
import type { ZodType } from 'zod';
import { endpointEntryOf, endpointSpecOf, isEndpointDoc, isReservedRoute, projectNamespaceOf, unitOf } from '@mosetta/content';
import { CONFIG_PATH } from '@mosetta/content/paths';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import { PageEditError } from '@mosetta/content/pageEdits';
import { PAGE_PRESET } from './pagePreset';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import type { ContentActionResult, IPaletteDraft, IPaletteDrafts, IPaletteRoles } from './contentCommon';

// ---- catalog: the public tile host descriptors (modules.json) of every tile host of the site ----

export const CATALOG_TOKEN = new SingleDiToken<CatalogService>('EDITOR_CATALOG_TOKEN');

const facetKey = (d: IModuleDescriptor) => `${d.reference.namespace}/${d.reference.name}/${d.reference.version}`;

const withSlash = (base: string): string => (base.endsWith('/') ? base : `${base}/`);

@DiService(CATALOG_TOKEN)
export class CatalogService {
  /** the site's tile hosts, the primary first */
  private readonly hosts: readonly ITileHostBase[];

  private readonly fetchImpl: typeof fetch;

  constructor(
    @DiInject(TILE_HOSTS_TOKEN)
    hosts: readonly ITileHostBase[],
  ) {
    this.hosts = hosts.map(({ key, publicBase }) => ({ key, publicBase: withSlash(publicBase) }));
    this.fetchImpl = fetch.bind(globalThis);
  }

  /**
   * Every tile the site may place, merged by the factory's own rule (a brand — one tile host, a tile
   * past the primary — with its integrity). The primary's descriptor is the editor's own: without
   * it nothing is offered. Another host that cannot be read is left out, said in the log.
   */
  async descriptors(): Promise<IModuleDescriptor[]> {
    const parts = await Promise.all(this.hosts.map(async ({ key, publicBase }, index) => {
      const res = await this.fetchImpl(`${publicBase}modules.json`);
      if (res.ok) return { key, public: (await res.json()) as IModuleDescriptor[], private: [] };
      await res.body?.cancel();
      if (index === 0) throw new Error(`catalog fetch failed: ${res.status}`);
      if (res.status !== 404) console.warn(`[mosetta editor] tile host ${key} answered ${res.status} — its tiles are not offered`);
      return { key, public: [], private: [] };
    }));
    const merged = mergeTileHosts(parts);
    for (const warning of merged.warnings) console.warn(`[mosetta editor] ${warning}`);
    return [...merged.public.entities];
  }

  /**
   * The drafts of the site's tile palettes — every tile host past the primary, as its public pool
   * says (ADR-0076): a palette that keeps none, or cannot be read, has none.
   */
  async drafts(): Promise<IPaletteDrafts[]> {
    const read = await Promise.all(this.hosts.slice(1).map(async ({ key, publicBase }): Promise<IPaletteDrafts | null> => {
      try {
        // kept by nobody long: the store serves it `no-cache` (a fetch's own `cache` is no option in every runtime)
        const res = await this.fetchImpl(`${publicBase}drafts/pool.json`);
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const pool = await res.json() as { drafts?: unknown };
        const drafts = (Array.isArray(pool.drafts) ? pool.drafts as IPaletteDraft[] : [])
          .filter((d) => typeof d?.n === 'number' && typeof d.version === 'string' && Array.isArray(d.blocks))
          .sort((a, b) => b.n - a.n);
        return drafts.length ? { palette: key, drafts } : null;
      } catch {
        return null;
      }
    }));
    return read.filter((p): p is IPaletteDrafts => p !== null);
  }

  /** where a file of an entity's folder is fetched — beside the entity's own artifact, at its tile host */
  private fileUrl(entity: IModuleDescriptor, file: unknown): string | undefined {
    const key = (entity as { provider?: string }).provider;
    const base = (key ? this.hosts.find((h) => h.key === key) : undefined) ?? this.hosts[0];
    return typeof file === 'string' && file && base ? `${base.publicBase}modules/${entity.id}/${file}` : undefined;
  }

  /** the public base of an entity's tile host when it is not the primary — where a page loads it from */
  private baseOf(entity: IModuleDescriptor): string | undefined {
    const key = (entity as { provider?: string }).provider;
    return key ? this.hosts.find((h) => h.key === key)?.publicBase : undefined;
  }

  /** palette entries: requested types (default: components), each paired with its editor facet */
  async entries(types?: string[]): Promise<ICatalogEntry[]> {
    const all = await this.descriptors();
    const editors = new Set(all.filter((d) => d.reference.type === 'editor').map(facetKey));
    const wanted = new Set(types && types.length ? types : ['component']);
    return all
      .filter((d) => wanted.has(d.reference.type))
      .map((d) => {
        const iconUrl = this.fileUrl(d, (d as { icon?: unknown }).icon);
        const docUrl = this.fileUrl(d, (d as { doc?: unknown }).doc);
        const base = this.baseOf(d);
        return { ...d, hasEditor: editors.has(facetKey(d)), ...(iconUrl ? { iconUrl } : {}), ...(docUrl ? { docUrl } : {}), ...(base ? { base } : {}) };
      });
  }

  /** the prefabs the libraries bring — placed LIVE, by a reference that names no version */
  async libraryPrefabs(): Promise<ILibraryPrefabEntry[]> {
    return (await this.descriptors())
      .filter((d) => d.reference.type === 'prefab')
      .map((d) => ({
        namespace: d.reference.namespace,
        name: d.reference.name,
        version: d.reference.version,
        reference: prefabReference(d.reference.namespace, d.reference.name),
      }));
  }

  /** the distributions the catalog describes — what each calls itself and its pictures */
  async distributions(): Promise<IDistributionEntry[]> {
    return (await this.descriptors())
      .filter((d) => d.reference.type === 'distribution')
      .map((d) => {
        const own = d as unknown as { title?: unknown; description?: unknown; source?: unknown; icon?: unknown; cover?: unknown; internal?: unknown; base?: unknown; changes?: unknown; service?: { grant?: unknown }; workbench?: Record<string, unknown> };
        const grant = Array.isArray(own.service?.grant) ? own.service.grant.filter((g): g is string => typeof g === 'string') : null;
        const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
        // the parts it plays in a workbench: the known ones, each an action's name
        const workbench = workbenchRolesOf(own.workbench) ?? {};
        const iconUrl = this.fileUrl(d, own.icon);
        const coverUrl = this.fileUrl(d, own.cover);
        return {
          id: d.id,
          namespace: d.reference.namespace,
          version: d.reference.version,
          title: text(own.title) ?? d.reference.namespace,
          ...(text(own.description) ? { description: text(own.description) } : {}),
          ...(text(own.source) ? { source: text(own.source) } : {}),
          ...(iconUrl ? { iconUrl } : {}),
          ...(coverUrl ? { coverUrl } : {}),
          ...(own.internal === true ? { internal: true } : {}),
          ...(own.base === true ? { base: true } : {}),
          ...(text(own.changes) ? { changes: text(own.changes) } : {}),
          ...(grant ? { service: { grant } } : {}),
          ...(Object.keys(workbench).length ? { workbench } : {}),
        };
      });
  }

  /** the palettes that play a part in a workbench: the newest version of each, where it says so */
  async roles(): Promise<IPaletteRoles[]> {
    const newest = new Map<string, IDistributionEntry>();
    for (const d of await this.distributions()) {
      const held = newest.get(d.namespace);
      if (!held || compareVersions(d.version, held.version) > 0) newest.set(d.namespace, d);
    }
    return [...newest.values()].flatMap((d) => (d.workbench ? [{ palette: d.namespace, version: d.version, workbench: d.workbench }] : []));
  }

  async knownReferences(): Promise<Set<string>> {
    return new Set((await this.descriptors()).map((d) => d.id));
  }
}

// ---- shared action machinery ----

export function collectNodeReferences(node: IBlueprintNodeDoc, into: Set<string>): void {
  into.add(node.reference);
  for (const child of node.children ?? []) collectNodeReferences(child, into);
}

export function pageReferences(page: IPageDoc): string[] {
  const refs = new Set<string>();
  collectNodeReferences(page, refs);
  if (page.fallback) refs.add(page.fallback);
  return [...refs];
}

/**
 * A tree's references checked the way each kind exists: a module against the catalog; a live
 * PREFAB is content (the project's) or the distribution's and never in the catalog — a missing one
 * renders the node's children without it. Inside a prefab a prefab is refused: one level only —
 * except in the site's page preset, which is never placed but copied into a new page, its prefabs
 * becoming the page's own (pagePreset.ts).
 */
export function referenceIssues(refs: readonly string[], known: ReadonlySet<string>, kind: ContentKind, name: string): string[] {
  const holdsPrefabs = kind === 'pages' || name === PAGE_PRESET;
  return refs.flatMap((ref) => {
    if (unitOf(ref) !== null) return holdsPrefabs ? [] : [`a prefab cannot hold a prefab: ${ref}`];
    return known.has(ref) ? [] : [`unknown tile reference: ${ref}`];
  });
}

/**
 * What an ADDRESS must be to go live: a route of the site's own (not the host's), and a handler of a
 * server module named. Whether the module holds the handler the runner learns from the catalog.
 */
export function endpointIssues(doc: IPageDoc): string[] {
  if (!endpointSpecOf(doc)) return ['an address names a handler: {"kind": "handler", "handler": <its name>}'];
  if (isReservedRoute(doc.pattern)) return [`the route ${doc.pattern} is the host's own — an address cannot take it`];
  return endpointEntryOf(doc) ? [] : ['the address names no handler of a server module'];
}

/** the document as it is stored: a prefab edited in a page's shape goes back to being a prefab */
export const storedFormOf = (kind: ContentKind, page: IPageDoc): unknown => (kind === 'prefabs' ? pageAsPrefab(page) : page);

/** the document as the editor edits it: a prefab in a page's shape */
export const editedFormOf = (kind: ContentKind, doc: unknown): IPageDoc => (kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc);

export class PublishValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`publish validation failed: ${issues.join('; ')}`);
  }
}

export const CONTENT_READ = 'content.read';
export const CONTENT_EDIT = 'content.edit';
export const CONTENT_PUBLISH = 'content.publish';
export const CONTENT_DELETE = 'content.delete';

// Base for every content action: for whoever may edit the content (the host vouches what a caller
// may do); builds domain schemas from the injected zod builder and maps domain failures to structured results (the editor UI branches on `code`; transport 5xx
// stays for real bugs).
export abstract class ContentAction<TIn extends {}, TOut extends {}> extends ServerAction<TIn, ContentActionResult<TOut>> {
  // set on every request: the glue invokes createSchema() BEFORE action(), so run() can deep-validate
  // stored documents (e.g. on publish) with the same injected zod the input was parsed with.
  protected schemas!: ContentSchemas;

  createSchema({ builder }: ICreateSchema): ZodType<TIn> {
    this.schemas = createContentSchemas(builder);
    return this.inputSchema(builder, this.schemas);
  }

  /** Read is the default; each mutation declares its own independent operation. */
  protected readonly permission: string = CONTENT_READ;

  /** Creation and upload actions must name a target scope; other resources use their stored meta. */
  protected readonly targetScope: boolean = false;

  protected readonly requireRead: boolean = false;

  protected readonly projectWide: boolean = false;

  protected readonly fixedScope: string | null = null;

  private access: { policy: AccessPolicy; caller: ICaller | null } | null = null;

  constructor(private readonly scopeContent: ContentRepository) {
    super();
  }

  protected readable(meta: IContentMeta): boolean {
    return this.access?.policy.can(this.access.caller, CONTENT_READ, meta.scopeId) ?? false;
  }

  async authorize({ caller, input, request }: IServerActionAccess<TIn>): Promise<boolean | Response> {
    const policy = ProjectAccess.of(request);
    if (!policy || !caller) return false;
    this.access = { policy, caller };
    const asked = input as { name?: unknown; kind?: unknown; scopeId?: unknown };
    if (this.targetScope) {
      return typeof asked.scopeId === 'string' && policy.can(caller, this.permission, asked.scopeId);
    }
    if (this.projectWide) return policy.can(caller, this.permission, '*');
    if (this.fixedScope) return policy.can(caller, this.permission, this.fixedScope);
    if (typeof asked.name !== 'string') return this.permission === CONTENT_READ && policy.any(caller, this.permission);
    let meta: IContentMeta | null = null;
    try {
      meta = await this.scopeContent.meta(asked.kind === 'prefabs' ? 'prefabs' : 'pages', asked.name);
    } catch (error) {
      if (!(error instanceof ContentError)) throw error;
      // A resource missing its migrated metadata is not assigned Common on demand.
    }
    if (meta && policy.can(caller, this.permission, meta.scopeId) && (!this.requireRead || this.readable(meta))) return true;
    if (this.permission === CONTENT_READ || this.requireRead) {
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Resource not found' } }), {
        status: 404, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    return false;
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
      // an assistant's operation that cannot be made as asked: said back, never a failure of the site
      if (e instanceof PageEditError) return { ok: false, code: 'BAD_EDIT', message: e.message };
      if (e instanceof ContentTransportError) {
        return { ok: false, code: e.status === 409 ? 'IMMUTABLE' : 'TRANSPORT', message: e.message };
      }
      throw e; // unexpected → the glue's 500
    }
  }
}

// ---- going live ----

export const PUBLISHER_TOKEN = new SingleDiToken<Publisher>('EDITOR_PUBLISHER_TOKEN');

export interface IPublishInput {
  readonly name: string;
  readonly draftId: string;
  readonly kind?: ContentKind;
  /** the name the publication goes by */
  readonly title?: string;
}

/**
 * What a draft passes to go live — the same for the editor's Publish and an assistant's tool. STRICT:
 * what would go live must re-validate against the schema (the draft may have been hand-edited on
 * disk), every reference must exist in the catalog, every block's settings must fit what its block
 * describes (its catalog entry's settings schema — a draft may hold anything while it is worked on,
 * the live site only what fits), and a page's route pattern must be unique among the OTHER live
 * pages. Validated in its PUBLISHED form: the working fields (undo stacks, seq, …) are stripped by
 * the publish itself. An ADDRESS points at server code, not at blocks: what it must be is its own.
 */
@DiService(PUBLISHER_TOKEN)
export class Publisher {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {}

  /** a prefab of the project the page places must be published — a draft-only one would show nothing */
  private async unpublishedPrefabs(refs: readonly string[]): Promise<string[]> {
    const namespace = projectNamespaceOf(await this.transport.read(CONFIG_PATH).catch(() => null));
    const own = refs.map(unitOf).filter((unit) => unit !== null && unit.namespace === namespace);
    if (!own.length) return [];
    const live = new Set((await this.content.list('prefabs')).filter((e) => e.meta.live != null).map((e) => e.name));
    return own.filter((unit) => !live.has(unit!.name)).map((unit) => `the prefab ${unit!.name} is not published`);
  }

  /** the draft as the next live revision — its number; what it fails is a PublishValidationError */
  async publish(schemas: ContentSchemas, { name, draftId, kind = 'pages', title }: IPublishInput): Promise<number> {
    const { doc: stored } = await this.content.loadDraft<object>(kind, name, draftId);
    const doc = publishedFormOf(stored);
    const issues: string[] = [];

    const shape = (kind === 'prefabs' ? schemas.prefabDoc : schemas.pageDoc).safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const edited = editedFormOf(kind, doc);
    const address = kind === 'pages' && isEndpointDoc(doc);
    const refs = address ? [] : pageReferences(edited);
    if (address) {
      issues.push(...endpointIssues(edited));
    } else {
      const descriptors = await this.catalog.descriptors();
      const known = new Set(descriptors.map((d) => d.id));
      issues.push(...referenceIssues(refs, known, kind, name));
      issues.push(...treeSettingsIssues(edited, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine));
    }
    // blocks taken from drafts (ADR-0076) are a preview's, never the site's: released first
    const fromDrafts = (doc as IPageDoc).previewOverride;
    if (fromDrafts) issues.push(`this page shows blocks from drafts (${fromDrafts}) — release them, then take the released version in each block's version menu`);

    if (kind === 'pages') {
      // the live routes are the publish markers — read side by side with the prefab check
      const pattern = (doc as IPageDoc).pattern;
      const [prefabIssues, live] = await Promise.all([this.unpublishedPrefabs(refs), this.content.livePatterns()]);
      issues.push(...prefabIssues);
      for (const [other, otherPattern] of live) {
        if (other !== name && otherPattern === pattern) issues.push(`pattern ${pattern} is already live on page ${other}`);
      }
    }

    if (issues.length) throw new PublishValidationError(issues);
    return this.content.publish(kind, name, draftId, title);
  }
}
