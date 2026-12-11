// Mutation server actions for pages and prefabs, forwarded through the host mutation port.
import {
  CONTENT_MUTATIONS_TOKEN,
  TContentSchemas,
  IPageDoc,
  isEndpointDoc,
  mutationValue,
} from '@mosetta/content';
import type { IContentMutationPort, IContentMutationTarget } from '@mosetta/content';
import { DiInject, DiServerAction, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import {
  CATALOG_TOKEN,
  CatalogService,
  ContentMutationAction,
  editedFormOf,
  endpointIssues,
  mutationTargetSchema,
  pageReferences,
  referenceIssues,
  storedFormOf,
} from './contentBase';
import {
  createPageDraftToken,
  createPageToken,
  deletePageToken,
  discardPageDraftToken,
  forkPageDraftToken,
  IKindInput,
  movePageToken,
  publishPageToken,
  savePageDraftToken,
} from './contentCommon';
import type { TPageStart } from './pagePreset';

type TPageInput = { name: string; page: IPageDoc; preset?: boolean } & IKindInput;
type TSaveInput = { target: IContentMutationTarget; name: string; draftId: string; page: IPageDoc } & IKindInput;
type TCreateDraftInput = { target: IContentMutationTarget; name: string; fromRev?: number } & IKindInput;
type TDraftInput = { name: string; draftId: string } & IKindInput;
type TPublishInput = TDraftInput & { target: IContentMutationTarget; title?: string };
type TNameInput = { name: string } & IKindInput;

/** Creates a new page or prefab along with its initial working draft. */
/** @action-case editor.content.create-page [auth,validation,happy,error,e2e] — Create a new page or prefab with its initial draft */
@DiServerAction(createPageToken, { capabilities: ['host.outbound'] })
export class CreatePageAction extends ContentMutationAction<
  TPageInput & { scopeId: string },
  { draftId: string; target: IContentMutationTarget; started?: TPageStart; doc?: IPageDoc }
> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TPageInput & { scopeId: string }> {
    return builder.object({
      name: schemas.entityName,
      page: schemas.pageDoc,
      scopeId: builder.string().min(1).max(200),
      preset: builder.boolean().optional(),
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ name, page, scopeId, preset, kind = 'pages' }: TPageInput & { scopeId: string }): Promise<{ draftId: string; target: IContentMutationTarget; started?: TPageStart; doc?: IPageDoc }> {
    const created = mutationValue(await this.mutations.create({
      name,
      kind,
      scopeId,
      document: storedFormOf(kind, page),
      preset,
      ...(kind === 'prefabs' ? { type: 'unit' as const } : {}),
    }));
    const rawDoc = (created as { readonly doc?: unknown }).doc;
    return rawDoc !== undefined ? { ...created, doc: editedFormOf(kind, rawDoc) } : created;
  }
}

/** Saves an existing page or prefab draft and reports non-blocking reference or endpoint warnings. */
/** @action-case editor.content.save-page-draft [auth,validation,happy,error,e2e] — Save a page or prefab draft and collect warnings */
@DiServerAction(savePageDraftToken, { capabilities: ['host.outbound'] })
export class SavePageDraftAction extends ContentMutationAction<TSaveInput, { warnings: string[] }> {
  constructor(
    @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TSaveInput> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      draftId: schemas.draftId,
      page: schemas.pageDoc,
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ name, target, draftId, page, kind = 'pages' }: TSaveInput): Promise<{ warnings: string[] }> {
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, page) }));
    const warnings = kind === 'pages' && isEndpointDoc(page)
      ? endpointIssues(page)
      : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    return { warnings };
  }
}

/** Creates a new draft forked from the live or specified published revision. */
/** @action-case editor.content.create-page-draft [auth,validation,happy,error] — Create a draft forked from a published revision */
@DiServerAction(createPageDraftToken, { capabilities: ['host.outbound'] })
export class CreatePageDraftAction extends ContentMutationAction<TCreateDraftInput, { draftId: string; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TCreateDraftInput> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      fromRev: schemas.revision.optional(),
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ target, fromRev }: TCreateDraftInput): Promise<{ draftId: string; target: IContentMutationTarget }> {
    return { ...mutationValue(await this.mutations.fork({ target, source: { revision: fromRev } })), target };
  }
}

/** Forks a local working document into a fresh draft identity during conflict resolution. */
/** @action-case editor.content.fork-page-draft [auth,validation,happy,error] — Fork a working document into a fresh draft */
@DiServerAction(forkPageDraftToken, { capabilities: ['host.outbound'] })
export class ForkPageDraftAction extends ContentMutationAction<TPageInput & { target: IContentMutationTarget }, { draftId: string; target: IContentMutationTarget }> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TPageInput & { target: IContentMutationTarget }> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      page: schemas.pageDoc,
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ target, page, kind = 'pages' }: TPageInput & { target: IContentMutationTarget }): Promise<{ draftId: string; target: IContentMutationTarget }> {
    return { ...mutationValue(await this.mutations.fork({ target, source: { document: storedFormOf(kind, page) } })), target };
  }
}

/** Publishes a page or prefab draft as the new live revision. */
/** @action-case editor.content.publish-page [auth,validation,happy,error,e2e] — Publish a page or prefab draft as the live revision */
@DiServerAction(publishPageToken, { capabilities: ['host.outbound'] })
export class PublishPageAction extends ContentMutationAction<TPublishInput, { live: number }> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TPublishInput> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      draftId: schemas.draftId,
      title: builder.string().max(80).optional(),
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ target, draftId, title }: TPublishInput): Promise<{ live: number }> {
    return mutationValue(await this.mutations.publish({ target, draftId, title }));
  }
}

/** Discards an unpublished page or prefab draft. */
/** @action-case editor.content.discard-page-draft [auth,validation,happy,error,e2e] — Discard an unpublished page or prefab draft */
@DiServerAction(discardPageDraftToken, { capabilities: ['host.outbound'] })
export class DiscardPageDraftAction extends ContentMutationAction<TDraftInput & { target: IContentMutationTarget }, {}> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TDraftInput & { target: IContentMutationTarget }> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      draftId: schemas.draftId,
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ target, draftId }: TDraftInput & { target: IContentMutationTarget }): Promise<{}> {
    return mutationValue(await this.mutations.discard({ target, draftId }));
  }
}

/** Deletes a managed page or prefab and all of its history. */
/** @action-case editor.content.delete-page [auth,validation,happy,error,e2e] — Delete a managed page or prefab and its history */
@DiServerAction(deletePageToken, { capabilities: ['host.outbound'] })
export class DeletePageAction extends ContentMutationAction<TNameInput & { target: IContentMutationTarget }, {}> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TNameInput & { target: IContentMutationTarget }> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ target }: TNameInput & { target: IContentMutationTarget }): Promise<{}> {
    return mutationValue(await this.mutations.delete({ target }));
  }
}

/** Moves a managed page or prefab to another scope and optionally renames it. */
/** @action-case editor.content.move-page [auth,validation,happy,error] — Move a managed page or prefab to another scope */
@DiServerAction(movePageToken, { capabilities: ['host.outbound'] })
export class MovePageAction extends ContentMutationAction<
  TNameInput & { target: IContentMutationTarget; scopeId: string; newName?: string },
  { target: IContentMutationTarget }
> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TNameInput & { target: IContentMutationTarget; scopeId: string; newName?: string }> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      kind: schemas.contentKind.optional(),
      scopeId: builder.string().min(1).max(200),
      newName: schemas.entityName.optional(),
    });
  }

  protected async run({ target, scopeId, newName }: TNameInput & { target: IContentMutationTarget; scopeId: string; newName?: string }): Promise<{ target: IContentMutationTarget }> {
    return mutationValue(await this.mutations.move({ target, scopeId, ...(newName === undefined ? {} : { name: newName }) }));
  }
}

export const CONTENT_MUTATION_ACTIONS = [
  CreatePageAction,
  SavePageDraftAction,
  CreatePageDraftAction,
  ForkPageDraftAction,
  PublishPageAction,
  DiscardPageDraftAction,
  DeletePageAction,
  MovePageAction,
];
