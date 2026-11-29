// Shared foundation for every editor content action: base authorization/error mapping,
// page/prefab form conversion, publisher service, and host mutation/reuse bindings.
import {
  boundedContentValidationIssues,
  collectNodeReferences,
  ContentCommandError,
  ContentError,
  ContentPublisher,
  ContentRepository,
  TContentSchemas,
  ContentTransportError,
  CONTENT_MUTATIONS_TOKEN,
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_REUSE_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  createContentSchemas,
  endpointIssues,
  HostContentMutations,
  HostContentReuse,
  IPageDoc,
  IPrefabDoc,
  pageAsPrefab,
  pageReferences,
  prefabAsPage,
  PublishValidationError,
  referenceIssues,
} from '@mosetta/content';
import type { TContentKind, IContentMeta, IContentMutationTarget, IContentTransport } from '@mosetta/content';
import { PageEditError } from '@mosetta/content/pageEdits';
import { DiService, SingleDiToken } from '@mosetta/di';
import { ProjectAccess, ProjectAllowances } from '@mosetta/server-action/access';
import type { AccessPolicy } from '@mosetta/server-action/access';
import { CallerFetchError } from '@mosetta/server-action/core';
import type { ICaller, ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, ICreateSchema, IServerActionPayload, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess } from '@mosetta/server-action/server';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService } from './contentCatalog';
import type { TContentActionResult } from './contentCommon';

export { CATALOG_TOKEN, CatalogService } from './contentCatalog';
export { collectNodeReferences, pageReferences, referenceIssues, endpointIssues, PublishValidationError };

/** the document as it is stored: a prefab edited in a page's shape goes back to being a prefab */
export const storedFormOf = (kind: TContentKind, page: IPageDoc): unknown => (kind === 'prefabs' ? pageAsPrefab(page) : page);

/** the document as the editor edits it: a prefab in a page's shape */
export const editedFormOf = (kind: TContentKind, doc: unknown): IPageDoc => (kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc);

export const CONTENT_READ = 'content.read';
export const CONTENT_EDIT = 'content.edit';
export const CONTENT_PUBLISH = 'content.publish';
export const CONTENT_DELETE = 'content.delete';

const notFoundResponse = (): Response => new Response(
  JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Resource not found' } }),
  { status: 404, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
);

/**
 * Base for editor content actions: authorizes callers against project scopes, builds domain
 * schemas from the injected zod builder, and translates domain failures into structured results.
 */
export abstract class ContentAction<TIn extends {}, TOut extends {}> extends ServerAction<TIn, TContentActionResult<TOut>> {
  // set on every request: the glue invokes createSchema() BEFORE action(), so run() can deep-validate
  // stored documents (e.g. on publish) with the same injected zod the input was parsed with.
  protected schemas!: TContentSchemas;

  /** Read is the default; each mutation declares its own independent operation. */
  protected readonly permission: string = CONTENT_READ;

  /** Creation and upload actions must name a target scope; other resources use their stored meta. */
  protected readonly targetScope: boolean = false;

  protected readonly requireRead: boolean = false;

  protected readonly projectWide: boolean = false;

  protected readonly fixedScope: string | null = null;

  private access: { policy: AccessPolicy; caller: ICaller | null } | null = null;

  protected authorizedMeta: { readonly kind: TContentKind; readonly name: string; readonly meta: IContentMeta } | null = null;

  constructor(private readonly scopeContent?: ContentRepository) {
    super();
  }

  createSchema({ builder }: ICreateSchema): ZodType<TIn> {
    this.schemas = createContentSchemas(builder);
    return this.inputSchema(builder, this.schemas);
  }

  protected readable(meta: IContentMeta): boolean {
    return this.access?.policy.can(this.access.caller, CONTENT_READ, meta.scopeId) ?? false;
  }

  private async readScopeMeta(kind: TContentKind, name: string): Promise<IContentMeta | null> {
    if (!this.scopeContent) return null;
    try {
      return await this.scopeContent.meta(kind, name);
    } catch (error) {
      if (!(error instanceof ContentError)) throw error;
      // fallback: a resource missing its migrated metadata is not assigned Common on demand
      return null;
    }
  }

  async authorize({ caller, input, request }: IServerActionAccess<TIn>): Promise<boolean | Response> {
    this.authorizedMeta = null;
    const policy = ProjectAccess.of(request);
    if (!policy || !caller) return false;
    this.access = { policy, caller };
    const asked = input as { name?: unknown; kind?: unknown; scopeId?: unknown };
    if (this.targetScope) return typeof asked.scopeId === 'string' && policy.can(caller, this.permission, asked.scopeId);
    if (this.projectWide) return policy.can(caller, this.permission, '*');
    if (this.fixedScope) return policy.can(caller, this.permission, this.fixedScope);
    if (typeof asked.name !== 'string') return this.permission === CONTENT_READ && policy.any(caller, this.permission);
    return this.authorizeNamedResource(policy, caller, asked);
  }

  private async authorizeNamedResource(
    policy: AccessPolicy,
    caller: ICaller,
    asked: { name?: unknown; kind?: unknown },
  ): Promise<boolean | Response> {
    const name = asked.name as string;
    const kind: TContentKind = asked.kind === 'prefabs' ? 'prefabs' : 'pages';
    const meta = await this.readScopeMeta(kind, name);
    if (meta && policy.can(caller, this.permission, meta.scopeId) && (!this.requireRead || this.readable(meta))) {
      this.authorizedMeta = { kind, name, meta };
      return true;
    }
    return this.permission === CONTENT_READ || this.requireRead ? notFoundResponse() : false;
  }

  protected abstract inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TIn>;

  protected abstract run(input: TIn): Promise<TOut>;

  async action({ input }: IServerActionPayload<TIn>): Promise<TContentActionResult<TOut>> {
    try {
      return { ok: true, ...(await this.run(input)) };
    } catch (caught) {
      const mapped = this.mapDomainError(caught);
      if (mapped) return mapped;
      throw caught; // unexpected → the glue's 500
    }
  }

  private mapDomainError(e: unknown): TContentActionResult<TOut> | null {
    if (e instanceof ContentCommandError) {
      return { ok: false, code: e.code, message: e.message, ...(e.issues ? { issues: e.issues } : {}) };
    }
    if (e instanceof ContentError) return { ok: false, code: e.code, message: e.message };
    if (e instanceof PublishValidationError) {
      return { ok: false, code: 'PUBLISH_VALIDATION', message: 'Content command refused', issues: boundedContentValidationIssues(e.issues) };
    }
    // an assistant's operation that cannot be made as asked: said back, never a failure of the site
    if (e instanceof PageEditError) return { ok: false, code: 'BAD_EDIT', message: e.message };
    if (e instanceof ContentTransportError) {
      if (e.status === 401 || e.status === 403 || e.status >= 500 && e.status <= 599) {
        throw new CallerFetchError(e.status, 'CONTENT_COMMAND_REFUSED', 'The content request could not be completed');
      }
      return { ok: false, code: e.status === 409 ? 'IMMUTABLE' : 'TRANSPORT', message: e.message };
    }
    return null;
  }
}

// ---- going live ----

export const PUBLISHER_TOKEN = new SingleDiToken<Publisher>('EDITOR_PUBLISHER_TOKEN');

export interface IPublishInput {
  readonly name: string;
  readonly draftId: string;
  readonly kind?: TContentKind;
  /** the name the publication goes by */
  readonly title?: string;
}

/**
 * Validates and publishes a page or prefab draft against the catalog schemas and live routes.
 */
@DiService(PUBLISHER_TOKEN)
export class Publisher extends ContentPublisher {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CATALOG_TOKEN) catalog: CatalogService,
    @DiInject(CONTENT_TRANSPORT_TOKEN) transport: IContentTransport,
  ) {
    super(content, catalog, transport, (page, descriptors) => treeSettingsIssues(page, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine));
  }
}

/** All protected bytes and permissions belong to Root. This proxy performs no implicit resource read. */
export abstract class ContentMutationAction<TIn extends {}, TOut extends {}> extends ContentAction<TIn, TOut> {
  constructor() {
    super();
  }

  override authorize({ caller, request }: IServerActionAccess<TIn>): Promise<boolean> {
    const policy = ProjectAccess.of(request);
    // An empty or foreign project floor cannot mint a private callback. Root checks the actual saved scope and operation.
    return Promise.resolve(!!caller && !!policy && ProjectAllowances.of(caller).some((one) => one.projectId === policy.projectId));
  }
}

export function mutationTargetSchema(builder: ICreateSchema['builder']): ZodType<IContentMutationTarget> {
  return builder.object({
    resourceId: builder.string().min(1).max(512),
    incarnation: builder.string().min(1).max(512),
    accessVersion: builder.number().int().positive(),
  }).strict();
}

@DiService(CONTENT_MUTATIONS_TOKEN)
export class EditorContentMutations extends HostContentMutations {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }
}

@DiService(CONTENT_REUSE_TOKEN)
export class EditorContentReuse extends HostContentReuse {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }
}
