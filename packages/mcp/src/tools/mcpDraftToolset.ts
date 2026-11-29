import type { IContentMutationTarget, IPageDoc } from '@mosetta/content';
import { PageEditEngine } from '@mosetta/content/pageEdits';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { McpSiteCaller } from './mcpSiteCaller';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

const { DRAFT, KIND, NAME, SITE, TARGET } = MCP_TOOL_SCHEMAS;

function assertDraftTargetAndSeq(
  stored: Readonly<Record<string, unknown>>,
  savedTarget: IContentMutationTarget | undefined,
  expected: { readonly target: IContentMutationTarget; readonly seq: number },
): void {
  const { target, seq } = expected;
  if (
    savedTarget?.resourceId !== target.resourceId
    || savedTarget.incarnation !== target.incarnation
    || savedTarget.accessVersion !== target.accessVersion
  ) {
    throw new McpToolError('CONFLICT: the resource changed — read it again');
  }
  if (stored.seq !== seq) {
    throw new McpToolError(`CONFLICT: the draft is at seq ${String(stored.seq)} — somebody saved after seq ${seq}; read it again`);
  }
}

/**
 * MCP toolset for the draft lifecycle of pages and prefabs: opening drafts,
 * applying optimistic-concurrency edits or replacements, publishing, and discarding.
 */
export class McpDraftToolset {
  constructor(private readonly site: McpSiteCaller) {}

  tools(): IMcpTool[] {
    return [
      this.createDraftTool(),
      this.editDraftTool(),
      this.saveDraftTool(),
      this.publishPageTool(),
      this.discardDraftTool(),
    ];
  }

  private createDraftTool(): IMcpTool {
    return {
      name: 'create_draft',
      title: 'Open a draft',
      description: 'A new draft of an existing page, copied from its live revision (or another published one). Returns draftId and target; read_page explicitly for its seq, outline and preview.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        target: TARGET,
        fromRev: { type: 'integer', minimum: 1, description: 'a published revision to start from (default: the live one)' },
        kind: KIND,
      }, ['site', 'name', 'target']),
      call: (args) => this.createDraft(args),
    };
  }

  private async createDraft(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const target = McpToolArgs.target(args);
    const kind = McpToolArgs.kind(args);
    const fromRev = McpToolArgs.int(args, 'fromRev', 1);
    const { draftId } = await this.site.content(site, 'createPageDraft', {
      name,
      target,
      kind,
      ...(fromRev ? { fromRev } : {}),
    }) as { draftId: string };
    return { name, target, draftId };
  }

  private editDraftTool(): IMcpTool {
    return {
      name: 'edit_draft',
      title: 'Edit a draft',
      description: [
        'Changes a draft by operations applied in order, all or none, as one step of its history (the workbench can undo it). Blocks are named by their ids as the outline shows them. Operations:',
        '{"op":"set","node":id,"path":[keys],"value":v} — a setting at a path in the block\'s settings, e.g. path ["text"], or ["values","t51"] on a translation block with value {"en":…,"ru":…};',
        '{"op":"unset","node":id,"path":[keys]};',
        '{"op":"insert","parent":id,"block":{reference, settings?, children?, id?},"slot"?:name,"index"?:n} — ids are made when not given;',
        '{"op":"remove","node":id}; {"op":"move","node":id,"parent":id,"slot"?:name,"index"?:n};',
        '{"op":"reference","node":id,"reference":fullId} — the block takes another version of its tile (a new release of the site\'s own code) or another tile, its settings kept;',
        '{"op":"upgrade","palette":name,"version":"x.y.z"} — every block of that tile palette on the page takes that version at once, settings kept (a new release in one step);',
        '{"op":"meta","meta":{title?, description?, image?, icon?, date?, category?, noindex?}} — null removes a field; {"op":"route","pattern":"/path"};',
        '{"op":"ssr","node"?:id,"value":true|false|null} — whether the server renders: on the page\'s root (no node) true puts the page\'s words in its HTML, for search engines and for links to a part of it (a new page starts with it); false on a block leaves its branch to the browser; null — the block says nothing;',
        '{"op":"fields","fields":[{node, setting, label?}]} — a prefab\'s open fields, all of them (an empty list: none).',
        '`seq` is the one last read; the edit is refused when somebody saved after it.',
      ].join(' '),
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        target: TARGET,
        draftId: DRAFT,
        seq: { type: 'integer', minimum: 1, description: 'the seq read with the draft' },
        ops: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', required: ['op'] }, description: 'the operations, in order' },
        kind: KIND,
      }, ['site', 'name', 'target', 'draftId', 'seq', 'ops']),
      call: (args) => this.editDraft(args),
    };
  }

  private async editDraft(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const target = McpToolArgs.target(args);
    const draftId = McpToolArgs.draft(args);
    const kind = McpToolArgs.kind(args);
    const seq = McpToolArgs.int(args, 'seq', 1)!;
    const { doc: stored, target: savedTarget } = await this.site.draftOf({ site, kind, name, draftId });
    assertDraftTargetAndSeq(stored, savedTarget, { target, seq });
    const { page, done } = PageEditEngine.applyEdits(stored as unknown as IPageDoc, args.ops, kind);
    const { warnings } = await this.site.content(site, 'savePageDraft', {
      name,
      target,
      draftId,
      page: { ...page, seq: seq + 1 },
      kind,
    }) as { warnings: string[] };
    const [preview, issues] = await Promise.all([
      this.site.previewLink({ site, kind, name, draft: draftId, pattern: page.pattern }),
      this.site.newSettingsIssues(site, stored as unknown as IPageDoc, page),
    ]);
    return {
      name,
      target,
      draftId,
      seq: seq + 1,
      done,
      preview,
      ...(warnings.length ? { warnings } : {}),
      ...issues,
    };
  }

  private saveDraftTool(): IMcpTool {
    return {
      name: 'save_draft',
      title: 'Replace a draft',
      description: 'Replaces a draft\'s page with the one given — the whole tree, route and meta — as one step of its history. For a new layout of a small page; to change a part of a page use edit_draft. `seq` is the one last read; the save is refused when somebody saved after it. Unknown references come back as warnings — publishing refuses them.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        target: TARGET,
        draftId: DRAFT,
        seq: { type: 'integer', minimum: 1, description: 'the seq read with the draft' },
        page: { type: 'object', description: 'the page: {id, reference, pattern, meta?, settings?, children}' },
        kind: KIND,
      }, ['site', 'name', 'target', 'draftId', 'seq', 'page']),
      call: (args) => this.saveDraft(args),
    };
  }

  private async saveDraft(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const target = McpToolArgs.target(args);
    const draftId = McpToolArgs.draft(args);
    const kind = McpToolArgs.kind(args);
    const seq = McpToolArgs.int(args, 'seq', 1)!;
    const { doc: stored, target: savedTarget } = await this.site.draftOf({ site, kind, name, draftId });
    assertDraftTargetAndSeq(stored, savedTarget, { target, seq });
    const next = {
      ...McpSiteCaller.contentOf(McpToolArgs.object(args, 'page')),
      createdAt: stored.createdAt,
      ...(stored.title !== undefined ? { title: stored.title } : {}),
      ...(stored.baseRev !== undefined ? { baseRev: stored.baseRev } : {}),
    } as unknown as IPageDoc;
    const page = { ...PageEditEngine.replacedPage(stored as unknown as IPageDoc, next), seq: seq + 1 };
    const { warnings } = await this.site.content(site, 'savePageDraft', {
      name,
      target,
      draftId,
      page,
      kind,
    }) as { warnings: string[] };
    const [preview, issues] = await Promise.all([
      this.site.previewLink({ site, kind, name, draft: draftId, pattern: page.pattern }),
      this.site.newSettingsIssues(site, stored as unknown as IPageDoc, page),
    ]);
    return {
      name,
      target,
      draftId,
      seq: seq + 1,
      preview,
      ...(warnings.length ? { warnings } : {}),
      ...issues,
    };
  }

  private publishPageTool(): IMcpTool {
    return {
      name: 'publish_page',
      title: 'Publish a draft',
      description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        target: TARGET,
        draftId: DRAFT,
        title: { type: 'string', maxLength: 80, description: 'what this publication is called' },
        kind: KIND,
      }, ['site', 'name', 'target', 'draftId']),
      annotations: { destructiveHint: false, openWorldHint: true },
      call: (args) => this.publishPage(args),
    };
  }

  private async publishPage(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const target = McpToolArgs.target(args);
    const draftId = McpToolArgs.draft(args);
    const kind = McpToolArgs.kind(args);
    const title = typeof args.title === 'string' ? args.title.slice(0, 80) : undefined;
    const { live } = await this.site.content(site, 'publishPage', {
      name,
      target,
      draftId,
      kind,
      ...(title ? { title } : {}),
    }) as { live: number };
    return { name, target, live };
  }

  private discardDraftTool(): IMcpTool {
    return {
      name: 'discard_draft',
      title: 'Discard a draft',
      description: 'Throws a draft away. The live page stays as it is.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        name: NAME,
        target: TARGET,
        draftId: DRAFT,
        kind: KIND,
      }, ['site', 'name', 'target', 'draftId']),
      annotations: { destructiveHint: true },
      call: (args) => this.discardDraft(args),
    };
  }

  private async discardDraft(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const name = McpToolArgs.name(args);
    const target = McpToolArgs.target(args);
    const draftId = McpToolArgs.draft(args);
    await this.site.content(site, 'discardPageDraft', {
      name,
      target,
      draftId,
      kind: McpToolArgs.kind(args),
    });
    return { name, target, discarded: draftId };
  }
}
