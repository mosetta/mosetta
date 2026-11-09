// The site's content as an ASSISTANT works with it: the editor's own work — read a page, open a
// draft, change it by small operations, publish — as actions of this module that offer themselves
// as tools. An editor of the site puts them on one of its MCP addresses (the workbench's API), and an
// assistant connected there calls them as the person it signed in as: editors only, like every
// action of this module. A page is read as an OUTLINE and changed by OPERATIONS by block id
// (@mosetta/content/pageEdits) — never rewritten whole to change a part of it.
import {
  ContentError,
  ContentRepository,
  ContentSchemas,
  CONTENT_REPOSITORY_TOKEN,
  ICatalogEntry,
  IBlueprintNodeDoc,
  IPageDoc,
} from '@mosetta/content';
import type { ContentKind } from '@mosetta/content';
import { applyEdits, branchOf, countBlocks, nodesOf, outlineOf } from '@mosetta/content/pageEdits';
import { compareVersions } from '@mosetta/content/versions';
import { PREFAB_CANVAS_PATTERN } from '@mosetta/content/units';
import { DiInject, DiServerAction, ICreateSchema, REQUEST_TOKEN } from '@mosetta/server-action/server';
import { ServerActionToken } from '@mosetta/server-action/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, ContentAction, editedFormOf, Publisher, PUBLISHER_TOKEN, storedFormOf } from './contentBase';
import { homeFrameOf, PAGE_PRESET, startedPage } from './pagePreset';

const token = <TIn extends {}, TOut>(actionName: string) => new ServerActionToken<TIn, TOut>({ actionName, serverModuleName: 'content' });

type TKindArg = { kind?: ContentKind };
type TArgs = Record<string, unknown>;

const KIND_WORDS = 'pages (default) or prefabs — the site\'s reusable parts';

/** the working fields a draft keeps beside its content: not what an assistant edits */
function contentOf(doc: object): IPageDoc {
  const { seq: _seq, createdAt: _createdAt, baseRev: _baseRev, title: _title, history: _history, redo: _redo, ...content } = doc as Record<string, unknown>;
  return content as unknown as IPageDoc;
}

/** where the host makes a preview link — its own route, the canvas's share button's too */
const PREVIEW_SHARE_PATH = '/__mosetta__/preview/share';

/**
 * A link that shows a draft for a day to whoever opens it, made by the host as the caller (their
 * key, or their session) — the assistant gives it to the person; none where the host makes none.
 */
async function previewOf(request: Request, kind: ContentKind, name: string, draftId: string, pattern: unknown): Promise<{ preview?: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const header of ['authorization', 'cookie']) {
    const value = request.headers.get(header);
    if (value) headers[header] = value;
  }
  try {
    const res = await fetch(new URL(PREVIEW_SHARE_PATH, request.url), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        previewToken: kind === 'prefabs' ? `prefab.${name}.${draftId}` : `${name}.${draftId}`,
        path: kind === 'prefabs' ? PREFAB_CANVAS_PATTERN : typeof pattern === 'string' ? pattern : '/',
        hours: 24,
      }),
    });
    const { url } = res.ok ? await res.json() as { url?: unknown } : {};
    return typeof url === 'string' ? { preview: url } : {};
  } catch {
    return {};
  }
}

/** how many settings issues a write names at most */
const ISSUES_SHOWN = 30;

/** the latest version of each entry by `keyOf` */
function latestBy<T>(entries: readonly T[], keyOf: (entry: T) => string, versionOf: (entry: T) => string): T[] {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    const held = latest.get(keyOf(entry));
    if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) latest.set(keyOf(entry), entry);
  }
  return [...latest.values()];
}

/** a page (or prefab) as it is live, at a revision, or one of its drafts — in the shape it is edited in */
async function documentOf(content: ContentRepository, kind: ContentKind, name: string, draftId?: string, rev?: number) {
  if (draftId) {
    const { doc } = await content.loadDraft<object>(kind, name, draftId);
    const edited = editedFormOf(kind, doc);
    return { page: contentOf(edited), about: { name, kind, draftId, seq: (edited as { seq?: number }).seq ?? 1 } };
  }
  const loaded = await content.load<object>(kind, name, rev);
  return { page: contentOf(editedFormOf(kind, loaded.doc)), about: { name, kind, rev: loaded.rev, live: loaded.meta.live === loaded.rev } };
}

// ---- reading ----

const listToken = token<TKindArg, unknown>('toolListPages');

@DiServerAction(listToken, {
  description: 'The site\'s pages (or prefabs): each with its route, whether it is live, and its drafts with the seq the next edit names. An address of the site (its API) is marked as one.',
  tool: { name: 'list_pages' },
  readOnly: true,
})
class ToolListPages extends ContentAction<TKindArg, { pages: unknown[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional().describe(KIND_WORDS) });
  }

  protected async run({ kind = 'pages' }: TKindArg) {
    const [entities, live] = await Promise.all([
      this.content.list(kind),
      kind === 'pages' ? this.content.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    return {
      pages: entities.map((entity) => ({
        name: entity.name,
        ...(kind === 'pages' ? { route: live.get(entity.name) ?? entity.drafts[0]?.pattern ?? null } : {}),
        live: entity.meta.live,
        ...(entity.meta.endpoint ? { address: entity.meta.endpoint } : {}),
        ...(entity.meta.locked ? { locked: true } : {}),
        drafts: entity.drafts.map((d) => ({ draftId: d.id, seq: d.seq, ...(d.title ? { title: d.title } : {}) })),
      })),
    };
  }
}

type TReadArgs = { name: string; draftId?: string; rev?: number; format?: 'outline' | 'nodes' | 'full' } & TKindArg;

const readToken = token<TReadArgs, unknown>('toolReadPage');

@DiServerAction(readToken, {
  description: 'A page as it is live (or at a published revision), or one of its drafts. format "outline" (default): a block a line — its id, what it is, its settings in short, every translation reference with its words; "nodes": every block as data {id, block, reference, parent, slot?, depth}; "full": the whole document (small pages only). A draft comes with the seq the next edit names.',
  tool: { name: 'read_page' },
  readOnly: true,
})
class ToolReadPage extends ContentAction<TReadArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page, as list_pages names it'),
      draftId: s.draftId.optional().describe('a draft to read instead of the live page'),
      rev: s.revision.optional().describe('a published revision (default: the live one)'),
      format: builder.enum(['outline', 'nodes', 'full']).optional().describe('outline (default), nodes or full'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TReadArgs>;
  }

  protected async run({ name, draftId, rev, format = 'outline', kind = 'pages' }: TReadArgs) {
    const { page, about } = await documentOf(this.content, kind, name, draftId, rev);
    if (format === 'full') return { ...about, page };
    if (format === 'nodes') return { ...about, blocks: countBlocks(page), nodes: nodesOf(page) };
    return { ...about, blocks: countBlocks(page), outline: outlineOf(page) };
  }
}

type TNodeArgs = { name: string; node: string; draftId?: string; rev?: number } & TKindArg;

const nodeToken = token<TNodeArgs, unknown>('toolReadNode');

@DiServerAction(nodeToken, {
  description: 'One block of a page whole — its settings and everything under it, as stored — with each translation reference in its settings resolved to its words.',
  tool: { name: 'read_node' },
  readOnly: true,
})
class ToolReadNode extends ContentAction<TNodeArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      node: builder.string().min(1).describe('the block id, as the outline shows it'),
      draftId: s.draftId.optional().describe('read it in a draft instead of the live page'),
      rev: s.revision.optional(),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TNodeArgs>;
  }

  protected async run({ name, node, draftId, rev, kind = 'pages' }: TNodeArgs) {
    const { page, about } = await documentOf(this.content, kind, name, draftId, rev);
    const branch = branchOf(page, node);
    return { ...about, node: branch.node, ...(branch.refs.length ? { refs: branch.refs } : {}) };
  }
}

const blocksToken = token<{}, unknown>('toolListBlocks');

@DiServerAction(blocksToken, {
  description: 'What a page of the site can be built of: its blocks (by the reference a node names, with a line on each — describe_block gives a block\'s settings), the prefabs of its libraries, and the page roots. The latest version of each.',
  tool: { name: 'list_blocks' },
  readOnly: true,
})
class ToolListBlocks extends ContentAction<{}, TArgs> {
  constructor(@DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({});
  }

  protected async run() {
    const [components, prefabs] = await Promise.all([this.catalog.entries(), this.catalog.libraryPrefabs()]);
    const blocks = latestBy(components.filter((c) => !(c as { internal?: boolean }).internal), (c) => `${c.reference.namespace}/${c.reference.name}`, (c) => c.reference.version)
      .sort((a, b) => a.id.localeCompare(b.id));
    const about = (c: ICatalogEntry): string | undefined => {
      const said = (c as { settings?: { description?: unknown } }).settings?.description;
      return typeof said === 'string' ? said : undefined;
    };
    return {
      blocks: blocks.filter((c) => !(c as { isRoot?: boolean }).isRoot).map((c) => ({ reference: c.id, palette: c.reference.namespace, name: c.reference.name, ...(about(c) ? { about: about(c) } : {}) })),
      roots: blocks.filter((c) => (c as { isRoot?: boolean }).isRoot).map((c) => c.id),
      prefabs: latestBy(prefabs, (p) => `${p.namespace}/${p.name}`, (p) => p.version).map((p) => ({ reference: p.reference, of: p.namespace })),
    };
  }
}

const describeToken = token<{ reference: string }, unknown>('toolDescribeBlock');

@DiServerAction(describeToken, {
  description: 'What a block keeps in its settings, as JSON Schema: every setting with what it does and the values it takes. Read it before writing a block\'s settings.',
  tool: { name: 'describe_block' },
  readOnly: true,
})
class ToolDescribeBlock extends ContentAction<{ reference: string }, TArgs> {
  constructor(@DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({ reference: builder.string().min(3).max(200).describe('the block as list_blocks names it, or <palette>/<name> for its newest version') });
  }

  protected async run({ reference: asked }: { reference: string }) {
    const entries = await this.catalog.entries();
    const short = /^([a-z0-9][a-z0-9-]*)\/([a-z][A-Za-z0-9]*)$/.exec(asked);
    const reference = short
      ? latestBy(entries.filter((e) => e.reference.namespace === short[1] && e.reference.name === short[2]), () => 'one', (e) => e.reference.version)[0]?.id
      : asked;
    if (!reference || !entries.some((e) => e.id === reference)) throw new ContentError('NOT_FOUND', `no block ${asked} here — list_blocks names them`);
    const described = blockSchemas(entries)(reference);
    if (!described) throw new ContentError('NOT_FOUND', `${asked} describes no settings — read a block of its kind on a page (read_node)`);
    return { reference, settings: described.schema, ...(described.own ? {} : { note: `its version has no schema of its own: this is version ${described.version}'s` }) };
  }
}

// ---- changing ----

/** what a write left wrong in the blocks' settings that was not wrong before it */
async function newSettingsIssues(catalog: CatalogService, before: IPageDoc | null, after: IPageDoc): Promise<{ settingsIssues?: string[] }> {
  const schemaOf = blockSchemas(await catalog.descriptors());
  const lines = (page: IPageDoc): string[] => treeSettingsIssues(page, schemaOf).map(settingsIssueLine);
  const known = new Set(before ? lines(before) : []);
  const fresh = lines(after).filter((issue) => !known.has(issue));
  if (!fresh.length) return {};
  return { settingsIssues: fresh.length > ISSUES_SHOWN ? [...fresh.slice(0, ISSUES_SHOWN), `… and ${fresh.length - ISSUES_SHOWN} more`] : fresh };
}

type TCreateDraftArgs = { name: string; fromRev?: number } & TKindArg;

const createDraftToken = token<TCreateDraftArgs, unknown>('toolCreateDraft');

@DiServerAction(createDraftToken, {
  description: 'A new draft of an existing page, copied from its live revision (or another published one): its outline and the seq the first edit names. Nothing changes on the site until publish_page.',
  tool: { name: 'create_draft' },
})
class ToolCreateDraft extends ContentAction<TCreateDraftArgs, TArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      fromRev: s.revision.optional().describe('a published revision to start from (default: the live one)'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TCreateDraftArgs>;
  }

  protected async run({ name, fromRev, kind = 'pages' }: TCreateDraftArgs) {
    const { id, doc } = await this.content.createDraft(kind, name, fromRev);
    const page = editedFormOf(kind, doc);
    return { name, draftId: id, seq: (page as { seq?: number }).seq ?? 1, ...await previewOf(this.request, kind, name, id, (page as { pattern?: unknown }).pattern), outline: outlineOf(contentOf(page)) };
  }
}

type TEditArgs = { name: string; draftId: string; seq: number; ops: TArgs[] } & TKindArg;

const editToken = token<TEditArgs, unknown>('toolEditDraft');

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

@DiServerAction(editToken, { description: EDIT_WORDS, tool: { name: 'edit_draft' } })
class ToolEditDraft extends ContentAction<TEditArgs, TArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.describe('the draft'),
      seq: builder.number().int().positive().describe('the seq read with the draft'),
      ops: builder.array(builder.record(builder.string(), builder.unknown())).min(1).max(50).describe('the operations, in order'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TEditArgs>;
  }

  protected async run({ name, draftId, seq, ops, kind = 'pages' }: TEditArgs) {
    const { doc } = await this.content.loadDraft<object>(kind, name, draftId);
    const stored = editedFormOf(kind, doc);
    const at = (stored as { seq?: number }).seq ?? 1;
    if (at !== seq) throw new ContentError('CONFLICT', `the draft is at seq ${at} — somebody saved after seq ${seq}; read it again`);
    const { page, done } = applyEdits(stored, ops, kind);
    await this.content.saveDraft(kind, name, draftId, storedFormOf(kind, { ...page, seq: seq + 1 }));
    return { name, draftId, seq: seq + 1, done, ...await previewOf(this.request, kind, name, draftId, page.pattern), ...await newSettingsIssues(this.catalog, stored, page) };
  }
}

type TCreatePageArgs = { name: string; route: string; title?: string; description?: string; blocks?: IBlueprintNodeDoc[]; root?: string };

const createPageToken = token<TCreatePageArgs, unknown>('toolCreatePage');

@DiServerAction(createPageToken, {
  description: 'A new page of the site, as its first draft — nothing goes live until publish_page. It starts as the site\'s pages do: from its page preset (the prefab pagePreset — the theme and whatever every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only.',
  tool: { name: 'create_page' },
})
class ToolCreatePage extends ContentAction<TCreatePageArgs, TArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page\'s name: lowerCamel letters and digits, never shown to visitors'),
      route: builder.string().regex(/^\//).max(200).describe('where it is: /about, /blog/{slug}'),
      title: builder.string().max(300).optional().describe('the title in the browser\'s tab and in search'),
      description: builder.string().max(1000).optional(),
      blocks: builder.array(s.treeNode).max(200).optional().describe('the page\'s own blocks: [{id, reference, settings?, children: []}]'),
      root: s.canonicalReference.optional().describe('the page root (default: the site\'s home page\'s)'),
    }) as unknown as ZodType<TCreatePageArgs>;
  }

  /** the root a new page takes: the one named, else the home page's, else the catalog's first */
  private async rootOf(named?: string): Promise<string> {
    if (named) return named;
    try {
      return editedFormOf('pages', (await this.content.load<object>('pages', 'home')).doc).reference;
    } catch {
      const roots = (await this.catalog.entries()).filter((c) => (c as { isRoot?: boolean }).isRoot);
      if (!roots[0]) throw new ContentError('NOT_FOUND', 'the site has no page root to start from — name one (list_blocks: roots)');
      return roots[0].id;
    }
  }

  /** what a new page of this site starts with: its preset, else its home page's frame */
  private async startOf(): Promise<IBlueprintNodeDoc[] | null> {
    const published = async (kind: ContentKind, name: string): Promise<IPageDoc | null> => {
      try {
        return editedFormOf(kind, (await this.content.load<object>(kind, name)).doc);
      } catch (e) {
        if (e instanceof ContentError) return null;
        throw e;
      }
    };
    const preset = await published('prefabs', PAGE_PRESET);
    if (preset) return preset.children ?? [];
    const home = await published('pages', 'home');
    const frame = home ? homeFrameOf(home.children ?? []) : [];
    return frame.length ? frame : null;
  }

  protected async run({ name, route, title, description, blocks = [], root }: TCreatePageArgs) {
    const start = await this.startOf();
    const placed = start ? startedPage(start, blocks) : null;
    const page: IPageDoc = {
      id: name,
      reference: await this.rootOf(root),
      pattern: route,
      ssr: true,
      ...(title || description ? { meta: { ...(title ? { title } : {}), ...(description ? { description } : {}) } } : {}),
      children: placed?.started ? placed.children : blocks,
    };
    const draftId = await this.content.create('pages', name, page);
    return { name, draftId, seq: 1, ...await previewOf(this.request, 'pages', name, draftId, page.pattern), outline: outlineOf(page), ...await newSettingsIssues(this.catalog, null, page) };
  }
}

type TPublishArgs = { name: string; draftId: string; title?: string } & TKindArg;

const publishToken = token<TPublishArgs, unknown>('toolPublishPage');

@DiServerAction(publishToken, {
  description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
  tool: { name: 'publish_page' },
})
class ToolPublishPage extends ContentAction<TPublishArgs, TArgs> {
  constructor(@DiInject(PUBLISHER_TOKEN) private readonly publisher: Publisher) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.describe('the draft to publish'),
      title: builder.string().max(80).optional().describe('what this publication is called'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TPublishArgs>;
  }

  protected async run(input: TPublishArgs) {
    return { name: input.name, live: await this.publisher.publish(this.schemas, input) };
  }
}

type TDiscardArgs = { name: string; draftId: string } & TKindArg;

const discardToken = token<TDiscardArgs, unknown>('toolDiscardDraft');

@DiServerAction(discardToken, {
  description: 'Throws a draft away. The live page stays as it is.',
  tool: { name: 'discard_draft' },
})
class ToolDiscardDraft extends ContentAction<TDiscardArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super();
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.describe('the draft to throw away'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TDiscardArgs>;
  }

  protected async run({ name, draftId, kind = 'pages' }: TDiscardArgs) {
    await this.content.discardDraft(kind, name, draftId);
    return { name, discarded: draftId };
  }
}

/** the module's tools — what a site's MCP address offers of its content */
export const CONTENT_TOOLS = [
  ToolListPages,
  ToolReadPage,
  ToolReadNode,
  ToolListBlocks,
  ToolDescribeBlock,
  ToolCreateDraft,
  ToolEditDraft,
  ToolCreatePage,
  ToolPublishPage,
  ToolDiscardDraft,
];
