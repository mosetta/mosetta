import type { IBlueprintNodeDoc, IContentMutationTarget, IPageDoc } from '@mosetta/content';
import { PageEditEngine, PageOutline } from '@mosetta/content/pageEdits';
import { PREFAB_CANVAS_PATTERN, prefabReference, unitOf } from '@mosetta/content/units';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { McpDraftToolset } from './mcpDraftToolset';
import { McpSiteCaller } from './mcpSiteCaller';
import { PAGE_PRESET } from './mcpSiteModels';
import type { IListedPage } from './mcpSiteModels';
import { MCP_TOOL_SCHEMAS, McpToolArgs, PATTERN_RE } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

const { DRAFT, FIELD, KIND, NAME, NEW_NODE, NODE, SCOPE, SITE } = MCP_TOOL_SCHEMAS;

function firstPrefabIn(node: IBlueprintNodeDoc): IBlueprintNodeDoc | null {
  for (const child of node.children ?? []) {
    if (unitOf(child.reference)) return child;
    const inner = firstPrefabIn(child);
    if (inner) return inner;
  }
  return null;
}

function startedNoteOf(started: string | undefined): { started?: string } {
  if (!started) return {};
  return {
    started: started === PAGE_PRESET
      ? 'from the site\'s page preset (prefab pagePreset): your blocks are in its outlet — read_page shows the whole page'
      : 'the site has no page preset: the page starts in the frame of its home page, your blocks inside it',
  };
}

/**
 * MCP toolset for listing, reading, and creating site pages and prefabs,
 * composed with `McpDraftToolset` for draft editing, replacement, publication, and discard.
 */
export class McpPageToolset {
  private readonly drafts: McpDraftToolset;

  constructor(private readonly site: McpSiteCaller) {
    this.drafts = new McpDraftToolset(site);
  }

  tools(): IMcpTool[] {
    return [
      this.listPagesTool(),
      this.readPageTool(),
      this.readNodeTool(),
      this.createPageTool(),
      this.createPrefabTool(),
      ...this.drafts.tools(),
    ];
  }

  private listPagesTool(): IMcpTool {
    return {
      name: 'list_pages',
      title: 'Pages of a site',
      description: 'The pages (or prefabs) of a site: the live revision and its route, and the drafts open on each, with the seq a save must name.',
      inputSchema: McpToolArgs.schema({ site: SITE, kind: KIND, scopeId: SCOPE }, ['site']),
      annotations: { readOnlyHint: true },
      call: (args) => this.listPages(args),
    };
  }

  private async listPages(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const input = {
      kind: McpToolArgs.kind(args),
      ...(args.scopeId === undefined ? {} : { scopeId: McpToolArgs.scope(args) }),
    };
    const { pages } = await this.site.content(site, 'listPages', input) as { pages: IListedPage[] };
    return pages.map((page) => ({
      name: page.name,
      target: page.target,
      scopeId: page.meta.scopeId,
      live: page.meta.live,
      ...(page.livePattern ? { route: page.livePattern } : {}),
      ...(page.meta.locked ? { locked: true } : {}),
      drafts: page.drafts.map((draft) => ({
        draftId: draft.id,
        seq: draft.seq,
        ...(draft.title ? { title: draft.title } : {}),
        ...(draft.pattern ? { route: draft.pattern } : {}),
        ...(draft.baseRev !== undefined ? { baseRev: draft.baseRev } : {}),
        createdAt: draft.createdAt,
      })),
    }));
  }

  private readPageTool(): IMcpTool {
    return {
      name: 'read_page',
      title: 'Read a page',
      description: 'A page as it is live (or at a published revision), or one of its drafts. `format`: "outline" (default) — a block a line: its id, what it is, its settings in short, every reference with the words it leads to and where they are kept; "nodes" — every block as data: {id, block, reference, parent, slot?, depth, label?}, to find blocks and their ids without reading text; "full" — the whole document (large: small pages only). A draft comes with the seq the next edit names.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        draftId: { ...DRAFT, description: 'a draft to read instead of the live page' },
        rev: { type: 'integer', minimum: 1, description: 'a published revision (default: the live one)' },
        format: {
          type: 'string',
          enum: ['outline', 'nodes', 'full'],
          description: 'outline (default), nodes (blocks as data) or full (the whole document)',
        },
        full: { type: 'boolean', description: 'the same as format "full" — kept for older callers' },
        kind: KIND,
      }, ['site', 'name']),
      annotations: { readOnlyHint: true },
      call: (args) => this.readPage(args),
    };
  }

  private async readPage(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const { doc, about } = await this.site.pageOf({ site, kind: McpToolArgs.kind(args), name, args });
    const page = McpSiteCaller.contentOf(doc);
    if (args.full === true || args.format === 'full') return { ...about, page };
    const pageDoc = page as unknown as IPageDoc;
    if (args.format === 'nodes') return { ...about, blocks: PageOutline.countBlocks(pageDoc), nodes: PageOutline.nodesOf(pageDoc) };
    return { ...about, blocks: PageOutline.countBlocks(pageDoc), bytes: JSON.stringify(page).length, outline: PageOutline.outlineOf(pageDoc) };
  }

  private readNodeTool(): IMcpTool {
    return {
      name: 'read_node',
      title: 'Read a block',
      description: 'One block of a page whole — its settings and everything under it, as stored — with each reference in its settings resolved: the words, by language, and the block and path they are kept at.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        node: { type: 'string', description: 'the block id, as the outline shows it' },
        draftId: { ...DRAFT, description: 'read it in a draft instead of the live page' },
        rev: { type: 'integer', minimum: 1 },
        kind: KIND,
      }, ['site', 'name', 'node']),
      annotations: { readOnlyHint: true },
      call: (args) => this.readNode(args),
    };
  }

  private async readNode(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    if (typeof args.node !== 'string' || !args.node) {
      throw new McpToolError('node: a block id as the outline shows it');
    }
    const { doc, about } = await this.site.pageOf({ site, kind: McpToolArgs.kind(args), name, args });
    const { node, refs } = PageOutline.branchOf(McpSiteCaller.contentOf(doc) as unknown as IPageDoc, args.node);
    return { ...about, node, ...(refs.length ? { refs } : {}) };
  }

  private createPageTool(): IMcpTool {
    return {
      name: 'create_page',
      title: 'Create a page',
      description: 'A new page of the site, as its first draft — nothing goes live until publish_page. The root is the site\'s page root unless one is named. It starts as the site\'s pages do: from the site\'s page preset (its prefab pagePreset — the theme and whatever else every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only. It renders on the server (edit_draft\'s ssr op says otherwise).',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: { type: 'string', description: 'the new page\'s name: lowerCamel letters and digits, unique in the site' },
        scopeId: SCOPE,
        pattern: { type: 'string', description: 'the route, e.g. /about or /blog/{slug}' },
        meta: { type: 'object', description: 'head words: {title?, description?, image?, icon?, date?, category?, noindex?}' },
        children: { type: 'array', items: NODE, description: 'the page\'s blocks' },
        root: { type: 'string', description: 'a root reference from list_blocks (default: the site\'s page root)' },
        preset: { type: 'boolean', description: 'false: the blocks as given, without the site\'s page preset (default true)' },
      }, ['site', 'scopeId', 'name', 'pattern']),
      call: (args) => this.createPage(args),
    };
  }

  private async createPage(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const scopeId = McpToolArgs.scope(args);
    const name = McpToolArgs.name(args);
    const pattern = McpToolArgs.stringArg(args, 'pattern', {
      pattern: PATTERN_RE,
      expected: 'a route starting with / — no spaces, no #',
    });
    const root = typeof args.root === 'string' ? args.root : await this.site.pageRootOf(site);
    const page: IPageDoc = {
      id: name,
      reference: root,
      pattern,
      ssr: true,
      children: (Array.isArray(args.children) ? args.children : []) as IPageDoc['children'],
      ...(args.meta !== undefined ? { meta: McpToolArgs.object(args, 'meta') } : {}),
    };
    const { draftId, target, started, doc } = await this.site.content(site, 'createPage', {
      name,
      scopeId,
      page,
      preset: args.preset !== false,
    }) as { draftId: string; target: IContentMutationTarget; started?: string; doc?: IPageDoc };
    const made = doc ?? (started
      ? (await this.site.draftOf({ site, kind: 'pages', name, draftId })).doc as unknown as IPageDoc
      : page);
    const [preview, issues] = await Promise.all([
      this.site.previewLink({ site, kind: 'pages', name, draft: draftId, pattern }),
      this.site.newSettingsIssues(site, null, made),
    ]);
    return { name, scopeId, target, draftId, seq: 1, preview, ...startedNoteOf(started), ...issues };
  }

  private createPrefabTool(): IMcpTool {
    return {
      name: 'create_prefab',
      title: 'Create a prefab',
      description: 'A new prefab of the site — blocks kept in one place and placed on many pages (a header, a footer, a contact card, a call to action) — as its first draft. It is placed once published (publish_page, kind "prefabs"). A placement shows the prefab as it is now: changing the prefab changes every page that places it. Its OPEN FIELDS are what each placement sets for itself (a title, a link, a picture): a block of the prefab by the id you gave it and one of its settings. An `outlet` block in it makes it a frame: a placement\'s own blocks go there. A prefab holds no other prefab.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: { type: 'string', description: 'the prefab\'s name: lowerCamel letters and digits, unique among the site\'s prefabs' },
        scopeId: SCOPE,
        children: { type: 'array', items: NEW_NODE, description: 'the prefab\'s blocks; give ids to the blocks its open fields name' },
        fields: { type: 'array', items: FIELD, description: 'its open fields (none: every placement is the same)' },
      }, ['site', 'scopeId', 'name', 'children']),
      call: (args) => this.createPrefab(args),
    };
  }

  private async createPrefab(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const scopeId = McpToolArgs.scope(args);
    const name = McpToolArgs.name(args);
    const [root, record] = await Promise.all([this.site.pageRootOf(site), this.site.siteRecord(site)]);
    const holder: IPageDoc = { id: name, reference: root, pattern: PREFAB_CANVAS_PATTERN, children: [] };
    const tree: IPageDoc = { ...holder, children: PageEditEngine.newBlocks(args.children, holder, 'children') };
    const nested = name === PAGE_PRESET ? null : firstPrefabIn(tree);
    if (nested) {
      throw new McpToolError(`children: ${nested.id} is a prefab — a prefab holds no other prefab; put its blocks in, or place both on the page`);
    }
    const fields = args.fields === undefined ? [] : PageEditEngine.fieldsOf(args.fields, tree, 'fields');
    const prefab: IPageDoc = fields.length ? { ...tree, fields } : tree;
    const { draftId, target } = await this.site.content(site, 'createPage', {
      name,
      scopeId,
      page: prefab,
      kind: 'prefabs',
    }) as { draftId: string; target: IContentMutationTarget };
    const reference = prefabReference(record.namespace, name);
    const [preview, issues] = await Promise.all([
      this.site.previewLink({ site, kind: 'prefabs', name, draft: draftId, pattern: PREFAB_CANVAS_PATTERN }),
      this.site.newSettingsIssues(site, null, prefab),
    ]);
    const fieldsHint = fields.length ? ',"settings":{"fields":{"<block id>":{"<setting>":value}}}' : '';
    return {
      name,
      scopeId,
      target,
      draftId,
      seq: 1,
      reference,
      preview,
      outline: PageOutline.outlineOf(prefab),
      placing: `once published: insert {"reference":"${reference}"${fieldsHint}} on a page draft`,
      ...issues,
    };
  }
}
