// Draft mutation MCP tools: create, edit, save, publish, and discard page or prefab drafts.
import {
  CONTENT_MUTATIONS_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  ContentError,
  ContentRepository,
  TContentSchemas,
  isEndpointDoc,
  ManagedContentSnapshot,
  mutationValue,
} from '@mosetta/content';
import type { IContentMutationPort, IContentMutationTarget, IContentTransport } from '@mosetta/content';
import { PageEditEngine, PageEditError } from '@mosetta/content/pageEdits';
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
import { ContentToolsSupport, TKindArg, TToolArgs } from './contentToolsSupport';

type TCreateDraftArgs = { target: IContentMutationTarget; name: string; fromRev?: number } & TKindArg;
type TEditArgs = { target: IContentMutationTarget; name: string; draftId: string; seq: number; ops: TToolArgs[] } & TKindArg;
type TPublishArgs = { target: IContentMutationTarget; name: string; draftId: string; title?: string } & TKindArg;
type TDiscardArgs = { target: IContentMutationTarget; name: string; draftId: string } & TKindArg;
type TSaveArgs = { target: IContentMutationTarget; name: string; draftId: string; seq: number; page: TToolArgs } & TKindArg;

const createDraftToken = ContentToolsSupport.token<TCreateDraftArgs, unknown>('toolCreateDraft');
const editToken = ContentToolsSupport.token<TEditArgs, unknown>('toolEditDraft');
const publishToken = ContentToolsSupport.token<TPublishArgs, unknown>('toolPublishPage');
const discardToken = ContentToolsSupport.token<TDiscardArgs, unknown>('toolDiscardDraft');
const saveToken = ContentToolsSupport.token<TSaveArgs, unknown>('toolSaveDraft');

const EDIT_WORDS = [
  'Changes a draft by operations applied in order, all or none, as one step of its history (the workbench can undo it). Blocks are named by their ids as the outline shows them. Operations:',
  '{"op":"set","node":id,"path":[keys],"value":v} — a setting at a path in the block\'s settings, e.g. ["text"], or ["values","t51"] on a translation block with value {"en":…,"ru":…};',
  '{"op":"unset","node":id,"path":[keys]};',
  '{"op":"insert","parent":id,"block":{reference, settings?, children?, id?},"slot"?:name,"index"?:n} — ids are made when not given;',
  '{"op":"remove","node":id}; {"op":"move","node":id,"parent":id,"slot"?:name,"index"?:n};',
  '{"op":"reference","node":id,"reference":fullId} — the block takes another version of its tile, its settings kept;',
  '{"op":"upgrade","palette":name,"version":"x.y.z"} — every block of that palette on the page takes that version at once;',
  '{"op":"meta","meta":{title?, description?, image?, icon?, date?, category?, noindex?}} — null removes a field; {"op":"route","pattern":"/path"};',
  '{"op":"ssr","node"?:id,"value":true|false|null} — whether the server renders: on the page\'s root (no node) true puts the page\'s words in its HTML, for search engines and for links to a part of it (a new page starts with it); false on a block leaves its branch to the browser; null — the block says nothing;',
  '{"op":"fields","fields":[{node, setting, label?}]} — a prefab\'s open fields, all of them.',
  '`seq` is the one last read; the edit is refused when somebody saved after it.',
].join(' ');

/** @action-case editor.tools.write.create-draft [auth,validation,happy,error] — Fork a published revision into a new draft via MCP tool */
@DiServerAction(createDraftToken, {
  description: 'A new draft of an existing page, copied from its live revision (or another published one). Returns its draft ID and managed target; read_page explicitly if its content is needed. Nothing changes on the site until publish_page.',
  tool: { name: 'create_draft' },
  capabilities: ['host.outbound'],
})
class ToolCreateDraft extends ContentMutationAction<TCreateDraftArgs, TToolArgs> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TCreateDraftArgs> {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, fromRev: schemas.revision.optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ name, target, fromRev }: TCreateDraftArgs): Promise<TToolArgs> {
    return { name, target, ...mutationValue(await this.mutations.fork({ target, source: { revision: fromRev } })) };
  }
}

/** @action-case editor.tools.write.edit [auth,validation,happy,error,e2e] — Apply ordered edit operations to a draft with seq check */
@DiServerAction(editToken, { description: EDIT_WORDS, tool: { name: 'edit_draft' }, capabilities: ['content.read', 'host.outbound'] })
class ToolEditDraft extends ContentMutationAction<TEditArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TEditArgs> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      draftId: schemas.draftId,
      seq: builder.number().int().positive(),
      ops: builder.array(builder.record(builder.string(), builder.unknown())).min(1).max(50),
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ name, target, draftId, seq, ops, kind = 'pages' }: TEditArgs): Promise<TToolArgs> {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const { doc } = await new ContentRepository(snapshot).loadDraft<object>(kind, name, draftId);
    if (JSON.stringify(snapshot.target(kind, name)) !== JSON.stringify(target)) throw new ContentError('CONFLICT', 'Resource changed');
    const stored = editedFormOf(kind, doc);
    const at = (stored as { seq?: number }).seq ?? 1;
    if (at !== seq) throw new ContentError('CONFLICT', 'Draft changed');
    const { page, done } = PageEditEngine.applyEdits(stored, ops, kind);
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, { ...page, seq: seq + 1 }) }));
    return { name, target, draftId, seq: seq + 1, done, ...await ContentToolsSupport.newSettingsIssues(this.catalog, stored, page) };
  }
}

/** @action-case editor.tools.write.publish [auth,validation,happy,error,e2e] — Publish a draft as the live page via MCP tool */
@DiServerAction(publishToken, {
  description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
  tool: { name: 'publish_page' },
  capabilities: ['host.outbound'],
})
class ToolPublishPage extends ContentMutationAction<TPublishArgs, TToolArgs> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TPublishArgs> {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, title: builder.string().max(80).optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId, title }: TPublishArgs): Promise<TToolArgs> {
    return { target, ...mutationValue(await this.mutations.publish({ target, draftId, title })) };
  }
}

/** @action-case editor.tools.write.discard [auth,validation,happy,error,e2e] — Discard an unpublished draft via MCP tool */
@DiServerAction(discardToken, { description: 'Throws a draft away. The live page stays as it is.', tool: { name: 'discard_draft' }, capabilities: ['host.outbound'] })
class ToolDiscardDraft extends ContentMutationAction<TDiscardArgs, TToolArgs> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TDiscardArgs> {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId }: TDiscardArgs): Promise<TToolArgs> {
    mutationValue(await this.mutations.discard({ target, draftId }));
    return { target, discarded: draftId };
  }
}

/** @action-case editor.tools.write.save [auth,validation,happy,error] — Replace a draft page document and report warnings */
@DiServerAction(saveToken, {
  description: 'Replaces a draft\'s page with the one given — the whole tree, route and meta — as one step of its history. For a new layout of a small page; to change a part of a page use edit_draft. `seq` is the one last read; the save is refused when somebody saved after it. Unknown references come back as warnings — publishing refuses them.',
  tool: { name: 'save_draft' },
  capabilities: ['host.outbound'],
})
class ToolSaveDraft extends ContentMutationAction<TSaveArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TSaveArgs> {
    return builder.object({
      target: mutationTargetSchema(builder),
      name: schemas.entityName,
      draftId: schemas.draftId,
      seq: builder.number().int().positive(),
      page: builder.record(builder.string(), builder.unknown()),
      kind: schemas.contentKind.optional(),
    });
  }

  protected async run({ name, target, draftId, seq, page: given, kind = 'pages' }: TSaveArgs): Promise<TToolArgs> {
    const page = { ...ContentToolsSupport.contentOf(given), seq: seq + 1 };
    const shape = this.schemas.pageDoc.safeParse(page);
    if (!shape.success) throw new PageEditError('Invalid page document');
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, page), replacement: true }));
    const warnings = kind === 'pages' && isEndpointDoc(page)
      ? endpointIssues(page)
      : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    return {
      name,
      target,
      draftId,
      seq: seq + 1,
      ...(warnings.length ? { warnings } : {}),
      ...await ContentToolsSupport.newSettingsIssues(this.catalog, null, page),
    };
  }
}

export const CONTENT_WRITE_TOOLS = [
  ToolCreateDraft,
  ToolEditDraft,
  ToolPublishPage,
  ToolDiscardDraft,
  ToolSaveDraft,
];
