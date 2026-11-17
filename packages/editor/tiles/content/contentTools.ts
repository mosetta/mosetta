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
  CONTENT_TRANSPORT_TOKEN,
  ICatalogEntry,
  IBlueprintNodeDoc,
  IPageDoc,
  isEndpointDoc,
  projectNamespaceOf,
} from '@mosetta/content';
import type { ContentKind, IContentTransport } from '@mosetta/content';
import { applyEdits, branchOf, countBlocks, fieldsOf, newBlocks, nodesOf, outlineOf, PageEditError, replacedPage } from '@mosetta/content/pageEdits';
import { compareVersions } from '@mosetta/content/versions';
import { CONFIG_PATH } from '@mosetta/content/paths';
import { MEDIA_UPLOAD_PATH } from '@mosetta/content/media';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { fetchedIcon, ICON_BYTES_MAX, pictureIcon, removeSiteIcon, SiteIconError, siteIconAddress, SVG_MAX, svgIcon, writeSiteIcon } from '@mosetta/content/siteIcon';
import { PREFAB_CANVAS_PATTERN, prefabReference, unitOf } from '@mosetta/content/units';
import { DATABASE_TOKEN, DiInject, DiServerAction, ICreateSchema, REQUEST_TOKEN, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IDatabase, IServerActionAccess } from '@mosetta/server-action/server';
import { CALLER_TOKEN, ServerActionToken } from '@mosetta/server-action/core';
import type { ICaller, ISiteOfCall } from '@mosetta/server-action/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, CONTENT_EDIT, CONTENT_PUBLISH, ContentAction, editedFormOf, endpointIssues, pageReferences, Publisher, PUBLISHER_TOKEN, referenceIssues, storedFormOf } from './contentBase';
import { homeFrameOf, PAGE_PRESET, startedPage } from './pagePreset';
import { SiteMemory } from '../memory/memoryLogic';
import { setSiteIconToken } from './contentCommon';
import type { ISiteIconAsk } from './contentCommon';

const token = <TIn extends {}, TOut>(actionName: string) => new ServerActionToken<TIn, TOut>({ actionName, serverModuleName: 'content' });

type TKindArg = { kind?: ContentKind };
type TListArgs = TKindArg & { scopeId?: string };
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
 * One of the HOST's doors for editors (a preview link, a place in the media store), asked as the
 * caller — their key, or their session; a service's delegation where the site granted that door.
 */
async function hostDoor(request: Request, path: string, body: unknown): Promise<{ ok: boolean; status: number; said: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const header of ['authorization', 'cookie']) {
    const value = request.headers.get(header);
    if (value) headers[header] = value;
  }
  const res = await fetch(new URL(path, request.url), { method: 'POST', headers, body: JSON.stringify(body) });
  const said = await res.json().catch(() => null) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, said };
}

/** what a host's door said when it refused, in a line */
const doorRefusal = (status: number, said: Record<string, unknown> | null): string => {
  const error = said?.error as { code?: unknown; message?: unknown } | undefined;
  return `the host answered ${status}${typeof error?.message === 'string' ? `: ${error.message}` : typeof error?.code === 'string' ? `: ${error.code}` : ''}`;
};

const previewTokenOf = (kind: ContentKind, name: string, draft: string): string => (kind === 'prefabs' ? `prefab.${name}.${draft}` : `${name}.${draft}`);
const previewPathOf = (kind: ContentKind, pattern: unknown): string => (kind === 'prefabs' ? PREFAB_CANVAS_PATTERN : typeof pattern === 'string' ? pattern : '/');

/**
 * A link that shows a draft for a day to whoever opens it, made by the host as the caller (their
 * key, or their session) — the assistant gives it to the person; none where the host makes none.
 */
async function previewOf(request: Request, kind: ContentKind, name: string, draftId: string, pattern: unknown): Promise<{ preview?: string }> {
  try {
    const { ok, said } = await hostDoor(request, PREVIEW_SHARE_PATH, { previewToken: previewTokenOf(kind, name, draftId), path: previewPathOf(kind, pattern), hours: 24 });
    return ok && typeof said?.url === 'string' ? { preview: said.url } : {};
  } catch {
    return {};
  }
}

/** an editor of the site, as the host vouches for them */
const personOf = (caller: ICaller | null): { via: string; login: string } | null => (
  typeof caller?.via === 'string' && typeof caller.login === 'string' && caller.login ? { via: caller.via, login: caller.login } : null);

/**
 * What a tool changed, written down in the site's journal as the person, by an assistant (tools are
 * an assistant's hands) — a journal that cannot be written never fails the change.
 */
async function journaled(db: IDatabase, transport: IContentTransport, caller: ICaller | null, action: string, summary: string): Promise<void> {
  const by = personOf(caller);
  if (!by) return;
  try {
    const documents = { read: (path: string) => transport.read(path), write: (path: string, json: unknown) => transport.write(path, json), delete: (path: string) => transport.delete(path) };
    await new SiteMemory(db, documents).write({ at: new Date().toISOString(), by, source: 'assistant', action, summary: summary.slice(0, 500) });
  } catch (e) {
    console.error('content tools: a change was not written down in the journal', e);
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

const scopesToken = token<{}, TArgs>('toolListScopes');

@DiServerAction(scopesToken, {
  description: 'The site\'s resource scopes and stable IDs. Choose a target explicitly when creating a page or prefab. Existing resources keep their saved scope.',
  tool: { name: 'list_scopes' },
  readOnly: true,
})
class ToolListScopes extends ServerAction<{}, TArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    // The host checks current participation and the credential ceiling on its scopes door.
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  private async read(path: string) {
    const response = await this.site.fetch(path, { headers: { accept: 'application/json' } });
    const said = await response.json().catch(() => null) as TArgs | null;
    return { ok: response.ok, status: response.status, said };
  }

  async action(): Promise<TArgs> {
    const described = await this.read(PROJECT_INFO_PATH);
    if (!described.ok || !described.said) return { ok: false, code: 'SCOPES', message: doorRefusal(described.status, described.said) };
    const path = hostCapabilitiesOf(described.said.capabilities).scopes;
    if (!path) return { ok: false, code: 'SCOPES', message: 'This host does not provide resource scopes.' };
    const scopes = await this.read(path);
    return scopes.ok && scopes.said ? { ...scopes.said, ok: true }
      : { ok: false, code: 'SCOPES', message: doorRefusal(scopes.status, scopes.said) };
  }
}

const listToken = token<TListArgs, unknown>('toolListPages');

@DiServerAction(listToken, {
  description: 'The site\'s pages (or prefabs): each with its route, whether it is live, and its drafts with the seq the next edit names. An address of the site (its API) is marked as one.',
  tool: { name: 'list_pages' },
  readOnly: true,
})
class ToolListPages extends ContentAction<TListArgs, { pages: unknown[] }> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional().describe(KIND_WORDS),
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional().describe('include only resources saved in this scope ID from list_scopes') });
  }

  protected async run({ kind = 'pages', scopeId }: TListArgs) {
    const [entities, live] = await Promise.all([
      this.content.list(kind),
      kind === 'pages' ? this.content.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    return {
      pages: entities.filter((entity) => (scopeId === undefined || entity.meta.scopeId === scopeId) && this.readable(entity.meta)).map((entity) => ({
        name: entity.name,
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

type TReadArgs = { name: string; draftId?: string; rev?: number; format?: 'outline' | 'nodes' | 'full' } & TKindArg;

const readToken = token<TReadArgs, unknown>('toolReadPage');

@DiServerAction(readToken, {
  description: 'A page as it is live (or at a published revision), or one of its drafts. format "outline" (default): a block a line — its id, what it is, its settings in short, every translation reference with its words; "nodes": every block as data {id, block, reference, parent, slot?, depth}; "full": the whole document (small pages only). A draft comes with the seq the next edit names.',
  tool: { name: 'read_page' },
  readOnly: true,
})
class ToolReadPage extends ContentAction<TReadArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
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
    super(content);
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(accessContent);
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(accessContent);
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

/** the editor's own palette — its roots are the generic ones */
const EDITOR_PALETTE = 'mosetta-editor';

/** the root a new page or prefab takes: its home page's, else the site's own kind of root before the editor's */
async function pageRootOf(content: ContentRepository, catalog: CatalogService): Promise<string> {
  try {
    return editedFormOf('pages', (await content.load<object>('pages', 'home')).doc).reference;
  } catch {
    const roots = latestBy((await catalog.entries()).filter((c) => (c as { isRoot?: boolean }).isRoot), (c) => `${c.reference.namespace}/${c.reference.name}`, (c) => c.reference.version);
    const root = roots.find((c) => c.reference.namespace !== EDITOR_PALETTE) ?? roots[0];
    if (!root) throw new ContentError('NOT_FOUND', 'the site has no page root to start from — name one (list_blocks: roots)');
    return root.id;
  }
}


/** a prefab placed inside a tree — a prefab holds no other prefab */
function firstPrefabIn(node: IBlueprintNodeDoc): IBlueprintNodeDoc | null {
  for (const child of node.children ?? []) {
    if (unitOf(child.reference)) return child;
    const inner = firstPrefabIn(child);
    if (inner) return inner;
  }
  return null;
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
  protected override readonly requireRead = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super(content);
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
  protected override readonly requireRead = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super(content);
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

type TCreatePageArgs = { scopeId: string; name: string; route: string; title?: string; description?: string; blocks?: IBlueprintNodeDoc[]; root?: string };

const createPageToken = token<TCreatePageArgs, unknown>('toolCreatePage');

@DiServerAction(createPageToken, {
  description: 'A new page of the site, as its first draft — nothing goes live until publish_page. It starts as the site\'s pages do: from its page preset (the prefab pagePreset — the theme and whatever every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only.',
  tool: { name: 'create_page' },
})
class ToolCreatePage extends ContentAction<TCreatePageArgs, TArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('an explicit target scope ID from list_scopes; the selected scope suggests where to create the page'),
      name: s.entityName.describe('the page\'s name: lowerCamel letters and digits, never shown to visitors'),
      route: builder.string().regex(/^\//).max(200).describe('where it is: /about, /blog/{slug}'),
      title: builder.string().max(300).optional().describe('the title in the browser\'s tab and in search'),
      description: builder.string().max(1000).optional(),
      blocks: builder.array(s.treeNode).max(200).optional().describe('the page\'s own blocks: [{id, reference, settings?, children: []}]'),
      root: s.canonicalReference.optional().describe('the page root (default: the site\'s home page\'s)'),
    }) as unknown as ZodType<TCreatePageArgs>;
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

  protected async run({ scopeId, name, route, title, description, blocks = [], root }: TCreatePageArgs) {
    const start = await this.startOf();
    const placed = start ? startedPage(start, blocks) : null;
    const page: IPageDoc = {
      id: name,
      reference: root ?? await pageRootOf(this.content, this.catalog),
      pattern: route,
      ssr: true,
      ...(title || description ? { meta: { ...(title ? { title } : {}), ...(description ? { description } : {}) } } : {}),
      children: placed?.started ? placed.children : blocks,
    };
    const draftId = await this.content.create('pages', name, page, scopeId);
    await journaled(this.db, this.transport, this.caller, 'create_page', `made the page ${route} (a draft)`);
    return { name, scopeId, draftId, seq: 1, ...await previewOf(this.request, 'pages', name, draftId, page.pattern), outline: outlineOf(page), ...await newSettingsIssues(this.catalog, null, page) };
  }
}

type TPublishArgs = { name: string; draftId: string; title?: string } & TKindArg;

const publishToken = token<TPublishArgs, unknown>('toolPublishPage');

@DiServerAction(publishToken, {
  description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
  tool: { name: 'publish_page' },
})
class ToolPublishPage extends ContentAction<TPublishArgs, TArgs> {
  protected override readonly permission = CONTENT_PUBLISH;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(PUBLISHER_TOKEN) private readonly publisher: Publisher,
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super(accessContent);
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
    const live = await this.publisher.publish(this.schemas, input);
    await journaled(this.db, this.transport, this.caller, 'publish_page', `published the ${input.kind === 'prefabs' ? 'prefab' : 'page'} ${input.name}${input.title ? ` — "${input.title}"` : ''}`);
    return { name: input.name, live };
  }
}

type TDiscardArgs = { name: string; draftId: string } & TKindArg;

const discardToken = token<TDiscardArgs, unknown>('toolDiscardDraft');

@DiServerAction(discardToken, {
  description: 'Throws a draft away. The live page stays as it is.',
  tool: { name: 'discard_draft' },
})
class ToolDiscardDraft extends ContentAction<TDiscardArgs, TArgs> {
  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository) {
    super(content);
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

type TSaveArgs = { name: string; draftId: string; seq: number; page: TArgs } & TKindArg;

const saveToken = token<TSaveArgs, unknown>('toolSaveDraft');

@DiServerAction(saveToken, {
  description: 'Replaces a draft\'s page with the one given — the whole tree, route and meta — as one step of its history. For a new layout of a small page; to change a part of a page use edit_draft. `seq` is the one last read; the save is refused when somebody saved after it. Unknown references come back as warnings — publishing refuses them.',
  tool: { name: 'save_draft' },
})
class ToolSaveDraft extends ContentAction<TSaveArgs, TArgs> {
  protected override readonly requireRead = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.describe('the draft'),
      seq: builder.number().int().positive().describe('the seq read with the draft'),
      page: builder.record(builder.string(), builder.unknown()).describe('the page: {id, reference, pattern, meta?, settings?, children}'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
    }) as unknown as ZodType<TSaveArgs>;
  }

  protected async run({ name, draftId, seq, page: given, kind = 'pages' }: TSaveArgs) {
    const shape = (kind === 'prefabs' ? this.schemas.prefabDoc : this.schemas.pageDoc).safeParse(contentOf(given));
    if (!shape.success) throw new PageEditError(`page: ${shape.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
    const { doc } = await this.content.loadDraft<object>(kind, name, draftId);
    const stored = editedFormOf(kind, doc) as IPageDoc & { seq?: number; createdAt?: unknown; title?: unknown; baseRev?: unknown };
    const at = stored.seq ?? 1;
    if (at !== seq) throw new ContentError('CONFLICT', `the draft is at seq ${at} — somebody saved after seq ${seq}; read it again`);
    // the working fields stay the draft's own, and the replacement is a step of its history — the
    // workbench's Undo brings back the page the person had
    const next = {
      ...contentOf(given),
      ...(stored.createdAt !== undefined ? { createdAt: stored.createdAt } : {}),
      ...(stored.title !== undefined ? { title: stored.title } : {}),
      ...(stored.baseRev !== undefined ? { baseRev: stored.baseRev } : {}),
    };
    const page = { ...replacedPage(stored, next), seq: seq + 1 } as IPageDoc;
    const warnings = kind === 'pages' && isEndpointDoc(page) ? endpointIssues(page) : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    await this.content.saveDraft(kind, name, draftId, storedFormOf(kind, page));
    return {
      name, draftId, seq: seq + 1,
      ...await previewOf(this.request, kind, name, draftId, page.pattern),
      ...(warnings.length ? { warnings } : {}),
      ...await newSettingsIssues(this.catalog, stored, page),
    };
  }
}

type TPrefabArgs = { scopeId: string; name: string; children: TArgs[]; fields?: TArgs[] };

const prefabToken = token<TPrefabArgs, unknown>('toolCreatePrefab');

@DiServerAction(prefabToken, {
  description: 'A new prefab of the site — blocks kept in one place and placed on many pages (a header, a footer, a contact card, a call to action) — as its first draft. It is placed once published (publish_page, kind "prefabs"). A placement shows the prefab as it is now: changing the prefab changes every page that places it. Its OPEN FIELDS are what each placement sets for itself (a title, a link, a picture): a block of the prefab by the id you gave it and one of its settings. An `outlet` block in it makes it a frame: a placement\'s own blocks go there. A prefab holds no other prefab.',
  tool: { name: 'create_prefab' },
})
class ToolCreatePrefab extends ContentAction<TPrefabArgs, TArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('an explicit target scope ID from list_scopes; the selected scope suggests where to create the prefab'),
      name: s.entityName.describe('the prefab\'s name: lowerCamel letters and digits, unique among the site\'s prefabs'),
      children: builder.array(builder.record(builder.string(), builder.unknown())).max(200).describe('the prefab\'s blocks: [{reference, id?, settings?, slot?, children?}]; give ids to the blocks its open fields name'),
      fields: builder.array(builder.record(builder.string(), builder.unknown())).max(50).optional().describe('its open fields: [{node: a block\'s id in the prefab, setting: one of its settings, label?}] (none: every placement is the same)'),
    }) as unknown as ZodType<TPrefabArgs>;
  }

  protected async run({ scopeId, name, children, fields }: TPrefabArgs) {
    const holder: IPageDoc = { id: name, reference: await pageRootOf(this.content, this.catalog), pattern: PREFAB_CANVAS_PATTERN, children: [] };
    const tree: IPageDoc = { ...holder, children: newBlocks(children, holder, 'children') };
    // placed one level deep: a prefab inside a prefab would never be expanded (the page preset is
    // copied into pages, not placed — its prefabs become the page's)
    const nested = name === PAGE_PRESET ? null : firstPrefabIn(tree);
    if (nested) throw new PageEditError(`children: ${nested.id} is a prefab — a prefab holds no other prefab; put its blocks in, or place both on the page`);
    const open = fields === undefined ? [] : fieldsOf(fields, tree, 'fields');
    const prefab: IPageDoc = open.length ? { ...tree, fields: open } : tree;
    const draftId = await this.content.create('prefabs', name, storedFormOf('prefabs', prefab), scopeId, 'unit');
    const namespace = projectNamespaceOf(await this.transport.read(CONFIG_PATH).catch(() => null));
    const reference = namespace ? prefabReference(namespace, name) : null;
    await journaled(this.db, this.transport, this.caller, 'create_prefab', `made the prefab ${name} (a draft)`);
    return {
      name,
      scopeId,
      draftId,
      seq: 1,
      ...(reference ? {
        reference,
        placing: `once published: insert {"reference":"${reference}"${open.length ? ',"settings":{"fields":{"<block id>":{"<setting>":value}}}' : ''}} on a page draft`,
      } : {}),
      ...await previewOf(this.request, 'prefabs', name, draftId, PREFAB_CANVAS_PATTERN),
      outline: outlineOf(prefab),
      ...await newSettingsIssues(this.catalog, null, prefab),
    };
  }
}

type TShareArgs = { name: string; draftId?: string; rev?: number; hours?: number; override?: string } & TKindArg;

const shareToken = token<TShareArgs, unknown>('toolSharePreview');

/** how long a shared preview works at most: a week */
const SHARE_HOURS_MAX = 168;

@DiServerAction(shareToken, {
  description: 'A link that shows a draft (or a published revision) to whoever opens it — read only, no sign-in, no account — until it expires: a day unless asked, a week at most. For showing work to somebody who does not edit the site. Every draft the tools hand out already comes with a day-long one. With `override`, the link shows some blocks taken from a draft build of the site\'s palette — on every page of the site the person opens from it.',
  tool: { name: 'share_preview' },
  readOnly: true,
})
class ToolSharePreview extends ContentAction<TShareArgs, TArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({
      name: s.entityName.describe('the page'),
      draftId: s.draftId.optional().describe('the draft to show'),
      rev: s.revision.optional().describe('a published revision to show instead'),
      hours: builder.number().int().min(1).max(SHARE_HOURS_MAX).optional().describe('how long the link works (default 24)'),
      kind: s.contentKind.optional().describe(KIND_WORDS),
      override: builder.string().max(1000).optional().describe('blocks taken from drafts of the site\'s palette: `<palette>.<block>:<draft>`, comma-separated, or a whole draft `<palette>:<draft>`'),
    }) as unknown as ZodType<TShareArgs>;
  }

  protected async run({ name, draftId, rev, hours = 24, kind = 'pages', override }: TShareArgs) {
    const { page, about } = await documentOf(this.content, kind, name, draftId, rev);
    const shown = draftId ?? `r${String((about as { rev?: number }).rev)}`;
    const { ok, status, said } = await hostDoor(this.request, PREVIEW_SHARE_PATH, {
      previewToken: previewTokenOf(kind, name, shown), path: previewPathOf(kind, page.pattern), hours, ...(override ? { previewOverride: override } : {}),
    });
    if (!ok || typeof said?.url !== 'string') throw new PageEditError(`no preview link: ${doorRefusal(status, said)}`);
    return { name, ...(draftId ? { draftId } : { rev: (about as { rev?: number }).rev }), url: said.url, ...(typeof said.expiresAt === 'string' ? { expiresAt: said.expiresAt } : {}) };
  }
}

type TPlaceArgs = { scopeId: string; name: string; type: string; size: number };

const placeToken = token<TPlaceArgs, unknown>('toolMediaUploadUrl');

@DiServerAction(placeToken, {
  description: 'An address to PUT one image or video to, straight into the site\'s media store (png, jpeg, gif, webp, avif up to 20 MB; mp4, webm up to 100 MB; no SVG). PUT the bytes with exactly the headers given, within 15 minutes (e.g. curl -X PUT -H … --data-binary @file); then `url` is the file\'s public address for a block\'s settings.',
  tool: { name: 'media_upload_url' },
})
class ToolMediaUploadUrl extends ContentAction<TPlaceArgs, TArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(REQUEST_TOKEN) private readonly request: Request) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('the target resource scope ID; use common when no other scope is selected'),
      name: builder.string().min(1).max(200).describe('the file name'),
      type: builder.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/).describe('its media type, e.g. image/png'),
      size: builder.number().int().positive().describe('its size in bytes'),
    });
  }

  protected async run(input: TPlaceArgs) {
    const { ok, status, said } = await hostDoor(this.request, MEDIA_UPLOAD_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', `no place for the file: ${doorRefusal(status, said)}`);
    return said;
  }
}

type TCopyArgs = { scopeId: string; source: string; name?: string };

const copyToken = token<TCopyArgs, unknown>('toolUploadMediaFromUrl');

/** the most an image copied in from an address may weigh */
const COPIED_MEDIA_MAX = 20 * 1024 * 1024;

/** a fetched body, refused past `max` bytes — a file that names no length cannot fill the isolate's memory */
async function bytesUpTo(res: Response, max: number): Promise<ArrayBuffer> {
  const reader = res.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new ContentError('TOO_LARGE', 'the file is more than 20 MB; use media_upload_url');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes.buffer;
}

@DiServerAction(copyToken, {
  description: 'Copies an image from a public address into the site\'s media store (png, jpeg, gif, webp, avif up to 20 MB) and gives its public address for a block\'s settings.',
  tool: { name: 'upload_media_from_url' },
})
class ToolUploadMediaFromUrl extends ContentAction<TCopyArgs, TArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(REQUEST_TOKEN) private readonly request: Request) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('the target resource scope ID; use common when no other scope is selected'),
      source: builder.string().regex(/^https?:\/\/\S+$/).max(2048).describe('the image\'s http(s) address'),
      name: builder.string().min(1).max(200).optional().describe('the file name to keep (default: from the address)'),
    });
  }

  protected async run({ source, name, scopeId }: TCopyArgs) {
    const fetched = await fetch(source, { redirect: 'follow' });
    if (!fetched.ok) {
      await fetched.body?.cancel();
      throw new ContentError('MEDIA', `${source} answered ${fetched.status}`);
    }
    if (Number(fetched.headers.get('content-length') ?? '0') > COPIED_MEDIA_MAX) {
      await fetched.body?.cancel();
      throw new ContentError('TOO_LARGE', 'the file is more than 20 MB; use media_upload_url');
    }
    const bytes = await bytesUpTo(fetched, COPIED_MEDIA_MAX);
    const type = (fetched.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const kept = name ?? (decodeURIComponent(new URL(source).pathname.split('/').pop() || '') || 'image');
    const { ok, status, said } = await hostDoor(this.request, MEDIA_UPLOAD_PATH, { scopeId, name: kept.slice(0, 200), type, size: bytes.byteLength });
    const place = said as { upload?: { method?: string; url?: string; headers?: Record<string, string> }; url?: string } | null;
    if (!ok || !place?.upload?.url || typeof place.url !== 'string') throw new ContentError('MEDIA', `no place for the file: ${doorRefusal(status, said)}`);
    const put = await fetch(place.upload.url, { method: place.upload.method ?? 'PUT', headers: place.upload.headers ?? {}, body: bytes });
    await put.body?.cancel();
    if (!put.ok) throw new ContentError('MEDIA', `the media store refused the file: ${put.status}`);
    return { url: place.url, type, size: bytes.byteLength };
  }
}

@DiServerAction(setSiteIconToken, {
  description: 'Sets the site\'s icon — the project\'s face in the workbench and the icon every page shows in the browser\'s tab (a page may name its own in its meta). '
    + 'Give an SVG you draw (viewBox 0 0 64 64, a few bold shapes that read at 16 px, at most three colours, shapes only) or the https address of a picture '
    + '(png, ico, webp, gif, jpeg or svg — the old site\'s favicon is copied in); remove: true goes back to none.',
  tool: { name: 'set_site_icon' },
})
class ToolSetSiteIcon extends ContentAction<ISiteIconAsk, { icon: string | null }> {
  protected override readonly fixedScope = 'common';

  protected override readonly permission = CONTENT_EDIT;

  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({
      svg: builder.string().max(SVG_MAX * 2).optional().describe(`the icon as SVG, up to ${SVG_MAX} characters`),
      url: builder.string().max(2048).optional().describe('an https address of a picture: png, ico, webp, gif, jpeg or svg'),
      // a picture's bytes, base64 — a third longer than the bytes
      picture: builder.object({ type: builder.string().max(100), base64: builder.string().max(Math.ceil(ICON_BYTES_MAX / 3) * 4) }).optional(),
      remove: builder.boolean().optional(),
    });
  }

  protected async run(asked: ISiteIconAsk) {
    const documents = { read: (path: string) => this.transport.read(path), write: (path: string, json: unknown) => this.transport.write(path, json), delete: (path: string) => this.transport.delete(path) };
    let icon: string | null = null;
    try {
      if (asked.remove === true) {
        await removeSiteIcon(documents);
      } else {
        const picture = typeof asked.svg === 'string' ? svgIcon(asked.svg)
          : asked.picture ? pictureIcon(Uint8Array.from(atob(asked.picture.base64), (c) => c.charCodeAt(0)), asked.picture.type)
            : typeof asked.url === 'string' ? await fetchedIcon(asked.url)
              : null;
        if (!picture) throw new SiteIconError('an SVG, the address of a picture, or remove: true');
        icon = siteIconAddress((await writeSiteIcon(documents, picture)).tag);
      }
    } catch (e) {
      if (e instanceof SiteIconError) throw new ContentError('MEDIA', e.message);
      throw e;
    }
    // every page wears it: what readers kept of the live site is read anew
    await this.content.refreshLiveSite();
    await journaled(this.db, this.transport, this.caller, 'set_site_icon', icon ? 'set the site\'s icon' : 'removed the site\'s icon');
    return { icon };
  }
}

/** the module's tools — what a site's MCP address offers of its content */
export const CONTENT_TOOLS = [
  ToolListScopes,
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
  ToolSaveDraft,
  ToolCreatePrefab,
  ToolSharePreview,
  ToolMediaUploadUrl,
  ToolUploadMediaFromUrl,
  ToolSetSiteIcon,
];
