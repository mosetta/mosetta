// Read-only MCP tools for inspecting scopes, pages, nodes, blocks, and published prefabs.
import {
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_REUSE_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  ContentError,
  ContentRepository,
  TContentSchemas,
  ICatalogEntry,
  ManagedContentSnapshot,
} from '@mosetta/content';
import type { IContentReusePort, IContentTransport } from '@mosetta/content';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { PageOutline } from '@mosetta/content/pageEdits';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerAction, ICreateSchema, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess } from '@mosetta/server-action/server';
import { blockSchemas } from '@mosetta/settings/check';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, ContentAction } from './contentBase';
import { ContentToolsSupport, TKindArg, TToolArgs } from './contentToolsSupport';

type TListArgs = TKindArg & { scopeId?: string };
type TReadArgs = { name: string; draftId?: string; rev?: number; format?: 'outline' | 'nodes' | 'full' } & TKindArg;
type TNodeArgs = { name: string; node: string; draftId?: string; rev?: number } & TKindArg;

const scopesToken = ContentToolsSupport.token<{}, TToolArgs>('toolListScopes');
const listToken = ContentToolsSupport.token<TListArgs, unknown>('toolListPages');
const readToken = ContentToolsSupport.token<TReadArgs, unknown>('toolReadPage');
const nodeToken = ContentToolsSupport.token<TNodeArgs, unknown>('toolReadNode');
const blocksToken = ContentToolsSupport.token<{}, unknown>('toolListBlocks');
const describeToken = ContentToolsSupport.token<{ reference: string }, unknown>('toolDescribeBlock');
const publishedPrefabsToolToken = ContentToolsSupport.token<{ names?: string[] }, TToolArgs>('toolPublishedPrefabs');

/** @action-case editor.tools.read.scopes [auth,validation,happy,error,e2e] — List project resource scopes via the host capabilities door */
@DiServerAction(scopesToken, {
  description: 'The site\'s resource scopes and stable IDs. Choose a target explicitly when creating a page or prefab. Existing resources keep their saved scope.',
  tool: { name: 'list_scopes' },
  readOnly: true, capabilities: ['host.outbound'],
})
class ToolListScopes extends ServerAction<{}, TToolArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>): boolean {
    // The host checks current participation and the credential ceiling on its scopes door.
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema): ZodType<{}> {
    return builder.object({});
  }

  private async read(path: string): Promise<{ ok: boolean; status: number; said: TToolArgs | null }> {
    const response = await this.site.fetch(path, { headers: { accept: 'application/json' } });
    const said = await response.json().catch(() => null) as TToolArgs | null;
    return { ok: response.ok, status: response.status, said };
  }

  async action(): Promise<TToolArgs> {
    const described = await this.read(PROJECT_INFO_PATH);
    if (!described.ok || !described.said) {
      return { ok: false, code: 'SCOPES', message: ContentToolsSupport.doorRefusal(described.status, described.said) };
    }
    const path = hostCapabilitiesOf(described.said.capabilities).scopes;
    if (!path) return { ok: false, code: 'SCOPES', message: 'This host does not provide resource scopes.' };
    const scopes = await this.read(path);
    return scopes.ok && scopes.said
      ? { ...scopes.said, ok: true }
      : { ok: false, code: 'SCOPES', message: ContentToolsSupport.doorRefusal(scopes.status, scopes.said) };
  }
}

/** @action-case editor.tools.read.list [auth,validation,happy,error,e2e] — List readable pages or prefabs for MCP tools */
@DiServerAction(listToken, {
  description: 'The site\'s pages (or prefabs): each with its route, whether it is live, and its drafts with the seq the next edit names. An address of the site (its API) is marked as one.',
  tool: { name: 'list_pages' },
  readOnly: true, capabilities: ['content.read'],
})
class ToolListPages extends ContentAction<TListArgs, { pages: unknown[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TListArgs> {
    return builder.object({
      kind: s.contentKind.optional().describe(ContentToolsSupport.KIND_WORDS),
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional().describe('include only resources saved in this scope ID from list_scopes'),
    });
  }

  protected async run({ kind = 'pages', scopeId }: TListArgs): Promise<{ pages: unknown[] }> {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const [entities, live] = await Promise.all([
      managedContent.list(kind),
      kind === 'pages' ? managedContent.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    return {
      pages: entities
        .filter((entity) => (scopeId === undefined || entity.meta.scopeId === scopeId) && this.readable(entity.meta))
        .map((entity) => ({
          name: entity.name,
          target: snapshot.target(kind, entity.name),
          scopeId: entity.meta.scopeId,
          ...(kind === 'pages' ? { route: live.get(entity.name) ?? entity.drafts[0]?.pattern ?? null } : {}),
          live: entity.meta.live,
          ...(entity.meta.endpoint ? { address: entity.meta.endpoint } : {}),
          ...(entity.meta.locked ? { locked: true } : {}),
          drafts: entity.drafts.map((d) => ({ draftId: d.id, seq: d.seq, ...(d.title ? { title: d.title } : {}) })),
        })),
    };
  }
}

/** @action-case editor.tools.read.read [auth,validation,happy,error,e2e] — Read a page or prefab as outline, nodes, or full document */
@DiServerAction(readToken, {
  description: 'A page as it is live (or at a published revision), or one of its drafts. format "outline" (default): a block a line — its id, what it is, its settings in short, every translation reference with its words; "nodes": every block as data {id, block, reference, parent, slot?, depth}; "full": the whole document (small pages only). A draft comes with the seq the next edit names.',
  tool: { name: 'read_page' },
  readOnly: true, capabilities: ['content.read'],
})
class ToolReadPage extends ContentAction<TReadArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TReadArgs> {
    return builder.object({
      name: s.entityName.describe('the page, as list_pages names it'),
      draftId: s.draftId.optional().describe('a draft to read instead of the live page'),
      rev: s.revision.optional().describe('a published revision (default: the live one)'),
      format: builder.enum(['outline', 'nodes', 'full']).optional().describe('outline (default), nodes or full'),
      kind: s.contentKind.optional().describe(ContentToolsSupport.KIND_WORDS),
    });
  }

  protected async run({ name, draftId, rev, format = 'outline', kind = 'pages' }: TReadArgs): Promise<TToolArgs> {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const { page, about } = await ContentToolsSupport.documentOf({ content: managedContent, kind, name, draftId, rev });
    if (format === 'full') return { target: snapshot.target(kind, name), ...about, page };
    if (format === 'nodes') return { target: snapshot.target(kind, name), ...about, blocks: PageOutline.countBlocks(page), nodes: PageOutline.nodesOf(page) };
    return { target: snapshot.target(kind, name), ...about, blocks: PageOutline.countBlocks(page), outline: PageOutline.outlineOf(page) };
  }
}

/** @action-case editor.tools.read.node [auth,validation,happy,error] — Read a single block branch and resolved translation refs */
@DiServerAction(nodeToken, {
  description: 'One block of a page whole — its settings and everything under it, as stored — with each translation reference in its settings resolved to its words.',
  tool: { name: 'read_node' },
  readOnly: true, capabilities: ['content.read'],
})
class ToolReadNode extends ContentAction<TNodeArgs, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: TContentSchemas): ZodType<TNodeArgs> {
    return builder.object({
      name: s.entityName.describe('the page'),
      node: builder.string().min(1).describe('the block id, as the outline shows it'),
      draftId: s.draftId.optional().describe('read it in a draft instead of the live page'),
      rev: s.revision.optional(),
      kind: s.contentKind.optional().describe(ContentToolsSupport.KIND_WORDS),
    });
  }

  protected async run({ name, node, draftId, rev, kind = 'pages' }: TNodeArgs): Promise<TToolArgs> {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const { page, about } = await ContentToolsSupport.documentOf({ content: managedContent, kind, name, draftId, rev });
    const branch = PageOutline.branchOf(page, node);
    return { target: snapshot.target(kind, name), ...about, node: branch.node, ...(branch.refs.length ? { refs: branch.refs } : {}) };
  }
}

/** @action-case editor.tools.read.blocks [auth,validation,happy,error,e2e] — List latest catalog blocks, roots, and library prefabs */
@DiServerAction(blocksToken, {
  description: 'What a page of the site can be built of: its blocks (by the reference a node names, with a line on each — describe_block gives a block\'s settings), the prefabs of its libraries, and the page roots. The latest version of each.',
  tool: { name: 'list_blocks' },
  readOnly: true, capabilities: [],
})
class ToolListBlocks extends ContentAction<{}, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<TToolArgs> {
    const [components, prefabs] = await Promise.all([this.catalog.entries(), this.catalog.libraryPrefabs()]);
    const blocks = ContentToolsSupport.latestBy(
      components.filter((c) => !(c as { internal?: boolean }).internal),
      (c) => `${c.reference.namespace}/${c.reference.name}`,
      (c) => c.reference.version,
    ).sort((a, b) => a.id.localeCompare(b.id));
    const about = (c: ICatalogEntry): string | undefined => {
      const said = c.summary ?? (c as { settings?: { description?: unknown } }).settings?.description;
      return typeof said === 'string' && said ? said : undefined;
    };
    return {
      blocks: blocks.filter((c) => !(c as { isRoot?: boolean }).isRoot).map((c) => ({
        reference: c.id,
        palette: c.reference.namespace,
        name: c.reference.name,
        ...(about(c) ? { about: about(c) } : {}),
      })),
      roots: blocks.filter((c) => (c as { isRoot?: boolean }).isRoot).map((c) => c.id),
      prefabs: ContentToolsSupport.latestBy(prefabs, (p) => `${p.namespace}/${p.name}`, (p) => p.version)
        .map((p) => ({ reference: p.reference, of: p.namespace })),
    };
  }
}

/** @action-case editor.tools.read.describe [auth,validation,happy,error] — Describe a block's settings schema from the catalog */
@DiServerAction(describeToken, {
  description: 'What a block keeps in its settings, as JSON Schema: every setting with what it does and the values it takes. Read it before writing a block\'s settings.',
  tool: { name: 'describe_block' },
  readOnly: true, capabilities: [],
})
class ToolDescribeBlock extends ContentAction<{ reference: string }, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{ reference: string }> {
    return builder.object({ reference: builder.string().min(3).max(200).describe('the block as list_blocks names it, or <palette>/<name> for its newest version') });
  }

  protected async run({ reference: asked }: { reference: string }): Promise<TToolArgs> {
    const entries = await this.catalog.entries(undefined, [asked]);
    const reference = ContentToolsSupport.resolveBlockReference(asked, entries);
    if (!reference || !entries.some((e) => e.id === reference)) {
      throw new ContentError('NOT_FOUND', `no block ${asked} here — list_blocks names them`);
    }
    const described = blockSchemas(await this.catalog.componentSettings([reference]))(reference);
    if (!described) throw new ContentError('NOT_FOUND', `${asked} describes no settings — read a block of its kind on a page (read_node)`);
    return {
      reference,
      settings: described.schema,
      ...(described.own ? {} : { note: `its version has no schema of its own: this is version ${described.version}'s` }),
    };
  }
}

/** @action-case editor.tools.read.published-prefabs [auth,validation,happy,error] — List or fetch published project prefabs for reuse */
@DiServerAction(publishedPrefabsToolToken, {
  tool: { name: 'published_prefabs' },
  readOnly: true, capabilities: ['host.outbound'],
  description: 'Lists project prefabs already published in any scope. With explicit names returns only their published trees for reuse. Private metadata and drafts are never included.',
})
class ToolPublishedPrefabs extends ContentAction<{ names?: string[] }, TToolArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: TContentSchemas): ZodType<{ names?: string[] }> {
    return builder.object({ names: builder.array(schemas.entityName).max(100).optional() });
  }

  protected async run(input: { names?: string[] }): Promise<TToolArgs> {
    const result = await this.reuse.publishedPrefabs(input);
    return { namespace: result.namespace, prefabs: result.prefabs };
  }
}

export const CONTENT_READ_TOOLS = [
  ToolPublishedPrefabs,
  ToolListScopes,
  ToolListPages,
  ToolReadPage,
  ToolReadNode,
  ToolListBlocks,
  ToolDescribeBlock,
];
