// Resource lifecycle MCP tools: create pages and prefabs, move, and delete managed resources.
import {
  CONTENT_MUTATIONS_TOKEN,
  TContentSchemas,
  IBlueprintNodeDoc,
  IPageDoc,
  mutationValue,
} from '@mosetta/content';
import type { IContentMutationPort, IContentMutationTarget } from '@mosetta/content';
import { PageEditEngine, PageEditError } from '@mosetta/content/pageEdits';
import { PREFAB_CANVAS_PATTERN } from '@mosetta/content/units';
import { DiInject, DiServerAction, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, ContentMutationAction, mutationTargetSchema, storedFormOf } from './contentBase';
import { ContentToolsSupport, TKindArg, TToolArgs } from './contentToolsSupport';
import { PAGE_PRESET } from './pagePreset';

type TCreatePageArgs = { scopeId: string; name: string; route: string; title?: string; description?: string; blocks?: IBlueprintNodeDoc[]; root?: string };
type TPrefabArgs = { scopeId: string; name: string; children: TToolArgs[]; fields?: TToolArgs[] };
type TTargetTool = { name: string; target: IContentMutationTarget } & TKindArg;
type TMoveTool = TTargetTool & { scopeId: string; newName?: string };

const createPageToken = ContentToolsSupport.token<TCreatePageArgs, unknown>('toolCreatePage');
const prefabToken = ContentToolsSupport.token<TPrefabArgs, unknown>('toolCreatePrefab');
const deleteResourceToken = ContentToolsSupport.token<TTargetTool, TToolArgs>('toolDeleteResource');
const moveResourceToken = ContentToolsSupport.token<TMoveTool, TToolArgs>('toolMoveResource');

/** @action-case editor.tools.resources.create-page [auth,validation,happy,error,e2e] — Create a new page draft via MCP resource tool */
@DiServerAction(createPageToken, {
  description: 'A new page of the site, as its first draft — nothing goes live until publish_page. It starts as the site\'s pages do: from its page preset (the prefab pagePreset — the theme and whatever every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only.',
  tool: { name: 'create_page' },
  capabilities: ['host.outbound'],
})
class ToolCreatePage extends ContentMutationAction<TCreatePageArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TCreatePageArgs> {
    return builder.object({
      scopeId: builder.string().min(1).max(200),
      name: schemas.entityName,
      route: builder.string().regex(/^\//).max(200),
      title: builder.string().max(300).optional(),
      description: builder.string().max(1000).optional(),
      blocks: builder.array(schemas.treeNode).max(200).optional(),
      root: schemas.canonicalReference.optional(),
    });
  }

  protected async run({ scopeId, name, route, title, description, blocks = [], root }: TCreatePageArgs): Promise<TToolArgs> {
    const page: IPageDoc = {
      id: name,
      reference: root ?? await ContentToolsSupport.pageRootOf(this.catalog),
      pattern: route,
      ssr: true,
      children: blocks,
      ...(title || description ? { meta: { ...(title ? { title } : {}), ...(description ? { description } : {}) } } : {}),
    };
    return {
      name,
      scopeId,
      ...mutationValue(await this.mutations.create({ kind: 'pages', name, scopeId, document: page, preset: true })),
      seq: 1,
      ...await ContentToolsSupport.newSettingsIssues(this.catalog, null, page),
    };
  }
}

/** @action-case editor.tools.resources.prefab [auth,validation,happy,error,e2e] — Create a new prefab draft with optional open fields */
@DiServerAction(prefabToken, {
  description: 'A new prefab of the site — blocks kept in one place and placed on many pages (a header, a footer, a contact card, a call to action) — as its first draft. It is placed once published (publish_page, kind "prefabs"). A placement shows the prefab as it is now: changing the prefab changes every page that places it. Its OPEN FIELDS are what each placement sets for itself (a title, a link, a picture): a block of the prefab by the id you gave it and one of its settings. An `outlet` block in it makes it a frame: a placement\'s own blocks go there. A prefab holds no other prefab.',
  tool: { name: 'create_prefab' },
  capabilities: ['host.outbound'],
})
class ToolCreatePrefab extends ContentMutationAction<TPrefabArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TPrefabArgs> {
    return builder.object({
      scopeId: builder.string().min(1).max(200),
      name: schemas.entityName,
      children: builder.array(builder.record(builder.string(), builder.unknown())).max(200),
      fields: builder.array(builder.record(builder.string(), builder.unknown())).max(50).optional(),
    });
  }

  protected async run({ scopeId, name, children, fields }: TPrefabArgs): Promise<TToolArgs> {
    const holder: IPageDoc = { id: name, reference: await ContentToolsSupport.pageRootOf(this.catalog), pattern: PREFAB_CANVAS_PATTERN, children: [] };
    const tree: IPageDoc = { ...holder, children: PageEditEngine.newBlocks(children, holder, 'children') };
    const nested = name === PAGE_PRESET ? null : ContentToolsSupport.firstPrefabIn(tree);
    if (nested) throw new PageEditError('A prefab cannot contain another prefab');
    const open = fields === undefined ? [] : PageEditEngine.fieldsOf(fields, tree, 'fields');
    const prefab: IPageDoc = open.length ? { ...tree, fields: open } : tree;
    return {
      name,
      scopeId,
      ...mutationValue(await this.mutations.create({ kind: 'prefabs', name, scopeId, document: storedFormOf('prefabs', prefab), type: 'unit' })),
      seq: 1,
      ...await ContentToolsSupport.newSettingsIssues(this.catalog, null, prefab),
    };
  }
}

/** @action-case editor.tools.resources.delete-resource [auth,validation,happy,error] — Delete a managed page or prefab by target */
@DiServerAction(deleteResourceToken, { tool: { name: 'delete_resource' }, description: 'Deletes a managed page or prefab and its history. Use the exact target returned by a managed read or list.', capabilities: ['host.outbound'] })
class ToolDeleteResource extends ContentMutationAction<TTargetTool, TToolArgs> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TTargetTool> {
    return builder.object({ name: schemas.entityName, target: mutationTargetSchema(builder), kind: schemas.contentKind.optional() });
  }

  protected async run({ target }: TTargetTool): Promise<TToolArgs> {
    mutationValue(await this.mutations.delete({ target }));
    return { deleted: true, target };
  }
}

/** @action-case editor.tools.resources.move-resource [auth,validation,happy,error] — Move a managed resource to a destination scope */
@DiServerAction(moveResourceToken, { tool: { name: 'move_resource' }, description: 'Moves a managed resource to an explicit destination scope, optionally renaming it. Both source and destination must permit resource.move.', capabilities: ['host.outbound'] })
class ToolMoveResource extends ContentMutationAction<TMoveTool, TToolArgs> {
  constructor(@DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<TMoveTool> {
    return builder.object({
      name: schemas.entityName,
      target: mutationTargetSchema(builder),
      kind: schemas.contentKind.optional(),
      scopeId: builder.string().min(1).max(200),
      newName: schemas.entityName.optional(),
    });
  }

  protected async run({ target, scopeId, newName }: TMoveTool): Promise<TToolArgs> {
    return mutationValue(await this.mutations.move({ target, scopeId, ...(newName === undefined ? {} : { name: newName }) }));
  }
}

export const CONTENT_RESOURCE_TOOLS = [
  ToolDeleteResource,
  ToolMoveResource,
  ToolCreatePage,
  ToolCreatePrefab,
];
