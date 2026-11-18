import { CONTENT_REUSE_TOKEN, CONTENT_MUTATIONS_TOKEN, ManagedContentSnapshot, mutationValue } from '@mosetta/content';
import type { IContentMutationPort, IContentMutationTarget, IContentReusePort } from '@mosetta/content';
import { ContentMutationAction, mutationTargetSchema } from './contentBase';
// The site's content as an ASSISTANT works with it: the editor's own work — read a page, open a
// draft, change it by small operations, publish — as actions of this module that offer themselves
// as tools. An editor of the site puts them on one of its MCP addresses (the workbench's API), and an
// assistant connected there calls them as the person it signed in as: editors only, like every
// action of this module. A page is read as an OUTLINE and changed by OPERATIONS by block id
// (@mosetta/content/pageEdits) — never rewritten whole to change a part of it.
import {
  ContentError,
  ContentTransportError,
  ContentRepository,
  ContentSchemas,
  CONTENT_REPOSITORY_TOKEN,
  CONTENT_TRANSPORT_TOKEN,
  ICatalogEntry,
  IBlueprintNodeDoc,
  IPageDoc,
  isEndpointDoc,
} from '@mosetta/content';
import type { ContentKind, IContentTransport } from '@mosetta/content';
import { applyEdits, branchOf, countBlocks, fieldsOf, newBlocks, nodesOf, outlineOf, PageEditError } from '@mosetta/content/pageEdits';
import { compareVersions } from '@mosetta/content/versions';
import { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH } from '@mosetta/content/media';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { ICON_BYTES_MAX, SVG_MAX } from '@mosetta/content/siteIcon';
import { SiteIconClient, SiteIconMutationError } from '@mosetta/content/siteIconMutations';
import { PREFAB_CANVAS_PATTERN, unitOf } from '@mosetta/content/units';
import { DiInject, DiServerAction, ICreateSchema, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { ServerActionToken } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, CONTENT_EDIT, ContentAction, editedFormOf, endpointIssues, pageReferences, referenceIssues, storedFormOf } from './contentBase';
import { PAGE_PRESET } from './pagePreset';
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
 * caller through the private site capability and the service grants attached by the host.
 */
async function hostDoor(site: ISiteOfCall, path: string, body: unknown): Promise<{ ok: boolean; status: number; said: Record<string, unknown> | null }> {
  const res = await site.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], s: ContentSchemas) {
    return builder.object({ kind: s.contentKind.optional().describe(KIND_WORDS),
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional().describe('include only resources saved in this scope ID from list_scopes') });
  }

  protected async run({ kind = 'pages', scopeId }: TListArgs) {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const [entities, live] = await Promise.all([
      managedContent.list(kind),
      kind === 'pages' ? managedContent.livePatterns().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
    ]);
    return {
      pages: entities.filter((entity) => (scopeId === undefined || entity.meta.scopeId === scopeId) && this.readable(entity.meta)).map((entity) => ({
        name: entity.name, target: snapshot.target(kind, entity.name),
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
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
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const { page, about } = await documentOf(managedContent, kind, name, draftId, rev);
    if (format === 'full') return { target: snapshot.target(kind, name), ...about, page };
    if (format === 'nodes') return { target: snapshot.target(kind, name), ...about, blocks: countBlocks(page), nodes: nodesOf(page) };
    return { target: snapshot.target(kind, name), ...about, blocks: countBlocks(page), outline: outlineOf(page) };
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
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository, @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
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
    const snapshot = new ManagedContentSnapshot(this.transport);
    const managedContent = new ContentRepository(snapshot);
    const { page, about } = await documentOf(managedContent, kind, name, draftId, rev);
    const branch = branchOf(page, node);
    return { target: snapshot.target(kind, name), ...about, node: branch.node, ...(branch.refs.length ? { refs: branch.refs } : {}) };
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
async function pageRootOf(catalog: CatalogService): Promise<string> {
  {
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

type TCreateDraftArgs = { target: IContentMutationTarget; name: string; fromRev?: number } & TKindArg;

const createDraftToken = token<TCreateDraftArgs, unknown>('toolCreateDraft');

@DiServerAction(createDraftToken, {
  description: 'A new draft of an existing page, copied from its live revision (or another published one). Returns its draft ID and managed target; read_page explicitly if its content is needed. Nothing changes on the site until publish_page.',
  tool: { name: 'create_draft' },
})
class ToolCreateDraft extends ContentMutationAction<TCreateDraftArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, fromRev: schemas.revision.optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ name, target, fromRev }: TCreateDraftArgs) {
    return { name, target, ...mutationValue(await this.mutations.fork({ target, source: { revision: fromRev } })) };
  }
}

type TEditArgs = { target: IContentMutationTarget; name: string; draftId: string; seq: number; ops: TArgs[] } & TKindArg;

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
class ToolEditDraft extends ContentMutationAction<TEditArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport, @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, seq: builder.number().int().positive(), ops: builder.array(builder.record(builder.string(), builder.unknown())).min(1).max(50), kind: schemas.contentKind.optional() }) as unknown as ZodType<TEditArgs>;
  }

  protected async run({ name, target, draftId, seq, ops, kind = 'pages' }: TEditArgs) {
    const snapshot = new ManagedContentSnapshot(this.transport);
    const { doc } = await new ContentRepository(snapshot).loadDraft<object>(kind, name, draftId);
    if (JSON.stringify(snapshot.target(kind, name)) !== JSON.stringify(target)) throw new ContentError('CONFLICT', 'Resource changed');
    const stored = editedFormOf(kind, doc); const at = (stored as { seq?: number }).seq ?? 1;
    if (at !== seq) throw new ContentError('CONFLICT', 'Draft changed');
    const { page, done } = applyEdits(stored, ops, kind);
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, { ...page, seq: seq + 1 }) }));
    return { name, target, draftId, seq: seq + 1, done, ...await newSettingsIssues(this.catalog, stored, page) };
  }
}

type TCreatePageArgs = { scopeId: string; name: string; route: string; title?: string; description?: string; blocks?: IBlueprintNodeDoc[]; root?: string };

const createPageToken = token<TCreatePageArgs, unknown>('toolCreatePage');

@DiServerAction(createPageToken, {
  description: 'A new page of the site, as its first draft — nothing goes live until publish_page. It starts as the site\'s pages do: from its page preset (the prefab pagePreset — the theme and whatever every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only.',
  tool: { name: 'create_page' },
})
class ToolCreatePage extends ContentMutationAction<TCreatePageArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ scopeId: builder.string().min(1).max(200), name: schemas.entityName, route: builder.string().regex(/^\//).max(200), title: builder.string().max(300).optional(), description: builder.string().max(1000).optional(), blocks: builder.array(schemas.treeNode).max(200).optional(), root: schemas.canonicalReference.optional() }) as unknown as ZodType<TCreatePageArgs>;
  }

  protected async run({ scopeId, name, route, title, description, blocks = [], root }: TCreatePageArgs) {
    const page: IPageDoc = { id: name, reference: root ?? await pageRootOf(this.catalog), pattern: route, ssr: true, children: blocks,
      ...(title || description ? { meta: { ...(title ? { title } : {}), ...(description ? { description } : {}) } } : {}) };
    return { name, scopeId, ...mutationValue(await this.mutations.create({ kind: 'pages', name, scopeId, document: page, preset: true })), seq: 1, ...await newSettingsIssues(this.catalog, null, page) };
  }
}

type TPublishArgs = { target: IContentMutationTarget; name: string; draftId: string; title?: string } & TKindArg;

const publishToken = token<TPublishArgs, unknown>('toolPublishPage');

@DiServerAction(publishToken, {
  description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
  tool: { name: 'publish_page' },
})
class ToolPublishPage extends ContentMutationAction<TPublishArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, title: builder.string().max(80).optional(), kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId, title }: TPublishArgs) {
    return { target, ...mutationValue(await this.mutations.publish({ target, draftId, title })) };
  }
}

type TDiscardArgs = { target: IContentMutationTarget; name: string; draftId: string } & TKindArg;

const discardToken = token<TDiscardArgs, unknown>('toolDiscardDraft');

@DiServerAction(discardToken, {
  description: 'Throws a draft away. The live page stays as it is.',
  tool: { name: 'discard_draft' },
})
class ToolDiscardDraft extends ContentMutationAction<TDiscardArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, kind: schemas.contentKind.optional() });
  }

  protected async run({ target, draftId }: TDiscardArgs) {
    mutationValue(await this.mutations.discard({ target, draftId })); return { target, discarded: draftId };
  }
}

type TSaveArgs = { target: IContentMutationTarget; name: string; draftId: string; seq: number; page: TArgs } & TKindArg;

const saveToken = token<TSaveArgs, unknown>('toolSaveDraft');

@DiServerAction(saveToken, {
  description: 'Replaces a draft\'s page with the one given — the whole tree, route and meta — as one step of its history. For a new layout of a small page; to change a part of a page use edit_draft. `seq` is the one last read; the save is refused when somebody saved after it. Unknown references come back as warnings — publishing refuses them.',
  tool: { name: 'save_draft' },
})
class ToolSaveDraft extends ContentMutationAction<TSaveArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ target: mutationTargetSchema(builder), name: schemas.entityName, draftId: schemas.draftId, seq: builder.number().int().positive(), page: builder.record(builder.string(), builder.unknown()), kind: schemas.contentKind.optional() }) as unknown as ZodType<TSaveArgs>;
  }

  protected async run({ name, target, draftId, seq, page: given, kind = 'pages' }: TSaveArgs) {
    const page = { ...contentOf(given), seq: seq + 1 };
    const shape = this.schemas.pageDoc.safeParse(page);
    if (!shape.success) throw new PageEditError('Invalid page document');
    mutationValue(await this.mutations.save({ target, draftId, document: storedFormOf(kind, page), replacement: true }));
    const warnings = kind === 'pages' && isEndpointDoc(page) ? endpointIssues(page) : referenceIssues(pageReferences(page), await this.catalog.knownReferences(), kind, name);
    return { name, target, draftId, seq: seq + 1, ...(warnings.length ? { warnings } : {}), ...await newSettingsIssues(this.catalog, null, page) };
  }
}

type TPrefabArgs = { scopeId: string; name: string; children: TArgs[]; fields?: TArgs[] };

const prefabToken = token<TPrefabArgs, unknown>('toolCreatePrefab');

@DiServerAction(prefabToken, {
  description: 'A new prefab of the site — blocks kept in one place and placed on many pages (a header, a footer, a contact card, a call to action) — as its first draft. It is placed once published (publish_page, kind "prefabs"). A placement shows the prefab as it is now: changing the prefab changes every page that places it. Its OPEN FIELDS are what each placement sets for itself (a title, a link, a picture): a block of the prefab by the id you gave it and one of its settings. An `outlet` block in it makes it a frame: a placement\'s own blocks go there. A prefab holds no other prefab.',
  tool: { name: 'create_prefab' },
})
class ToolCreatePrefab extends ContentMutationAction<TPrefabArgs, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ scopeId: builder.string().min(1).max(200), name: schemas.entityName, children: builder.array(builder.record(builder.string(), builder.unknown())).max(200), fields: builder.array(builder.record(builder.string(), builder.unknown())).max(50).optional() }) as unknown as ZodType<TPrefabArgs>;
  }

  protected async run({ scopeId, name, children, fields }: TPrefabArgs) {
    const holder: IPageDoc = { id: name, reference: await pageRootOf(this.catalog), pattern: PREFAB_CANVAS_PATTERN, children: [] };
    const tree: IPageDoc = { ...holder, children: newBlocks(children, holder, 'children') };
    const nested = name === PAGE_PRESET ? null : firstPrefabIn(tree);
    if (nested) throw new PageEditError('A prefab cannot contain another prefab');
    const open = fields === undefined ? [] : fieldsOf(fields, tree, 'fields');
    const prefab: IPageDoc = open.length ? { ...tree, fields: open } : tree;
    return { name, scopeId, ...mutationValue(await this.mutations.create({ kind: 'prefabs', name, scopeId, document: storedFormOf('prefabs', prefab), type: 'unit' })), seq: 1, ...await newSettingsIssues(this.catalog, null, prefab) };
  }
}

type TShareArgs = { name: string; draftId?: string; rev?: number; hours?: number; override?: string } & TKindArg;

const shareToken = token<TShareArgs, unknown>('toolSharePreview');

/** how long a shared preview works at most: a week */
const SHARE_HOURS_MAX = 168;

@DiServerAction(shareToken, {
  description: 'A link that shows a draft (or a published revision) to whoever opens it — read only, no sign-in, no account — until it expires: a day unless asked, a week at most. For showing work to somebody who does not edit the site. With `override`, the link shows some blocks taken from a draft build of the site\'s palette — on every page of the site the person opens from it.',
  tool: { name: 'share_preview' },
  readOnly: true,
})
class ToolSharePreview extends ContentAction<TShareArgs, TArgs> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) private readonly content: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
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
    const { ok, status, said } = await hostDoor(this.site, PREVIEW_SHARE_PATH, {
      previewToken: previewTokenOf(kind, name, shown), path: previewPathOf(kind, page.pattern), hours, ...(override ? { previewOverride: override } : {}),
    });
    if (!ok || typeof said?.url !== 'string') throw new PageEditError(`no preview link: ${doorRefusal(status, said)}`);
    return { name, ...(draftId ? { draftId } : { rev: (about as { rev?: number }).rev }), url: said.url, ...(typeof said.expiresAt === 'string' ? { expiresAt: said.expiresAt } : {}) };
  }
}

type TPlaceArgs = { scopeId: string; name: string; type: string; size: number; sha256: string };

const placeToken = token<TPlaceArgs, unknown>('toolMediaUploadUrl');

@DiServerAction(placeToken, {
  description: 'A short-lived PUT to private staging for one image or video (png, jpeg, gif, webp, avif up to 20 MB; mp4, webm up to 100 MB; no SVG). PUT the bytes with exactly the headers given, before expiresAtMs. This only fills private staging; call complete_media after PUT to save a private reference; publish_media is a separate operation.',
  tool: { name: 'media_upload_url' },
})
class ToolMediaUploadUrl extends ContentAction<TPlaceArgs, TArgs> {
  protected override readonly targetScope = true;

  protected override readonly permission = CONTENT_EDIT;

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({
      scopeId: builder.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).describe('the target resource scope ID; use common when no other scope is selected'),
      name: builder.string().min(1).max(200).describe('the file name'),
      type: builder.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/).describe('its media type, e.g. image/png'),
      size: builder.number().int().positive().describe('its size in bytes'),
      sha256: builder.string().regex(/^[a-f0-9]{64}$/).describe('SHA256 of the bytes in lowercase hex'),
    });
  }

  protected async run(input: TPlaceArgs) {
    const { ok, status, said } = await hostDoor(this.site, MEDIA_UPLOAD_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', `no place for the file: ${doorRefusal(status, said)}`);
    return said;
  }
}

const finalizeMediaToken = token<{ ticket: string }, TArgs>('toolFinalizeMedia');
@DiServerAction(finalizeMediaToken, { description: 'Saves staged bytes after a fresh content.edit check by the original uploader; returns a private resource reference.', tool: { name: 'complete_media' } })
class ToolFinalizeMedia extends ServerAction<{ ticket: string }, TArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{ ticket: string }>) {
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ ticket: builder.string().regex(/^[a-f0-9]{64}$/) });
  }

  async action({ input }: IServerActionPayload<{ ticket: string }>): Promise<TArgs> {
    // Root selects the saved resource/scope and original credential; no permission claims cross this door.
    const { ok, status, said } = await hostDoor(this.site, MEDIA_COMPLETE_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', doorRefusal(status, said));
    return said;
  }
}

type TPublishMedia = { resourceId: string; incarnation: string };
const publishMediaToken = token<TPublishMedia, TArgs>('toolPublishMedia');
@DiServerAction(publishMediaToken, { description: 'Publishes immutable saved media with content.publish in its actual saved scope; content.read is not required.', tool: { name: 'publish_media' } })
class ToolPublishMedia extends ServerAction<TPublishMedia, TArgs> {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize({ caller }: IServerActionAccess<TPublishMedia>) {
    return typeof caller?.id === 'string' && caller.id.length > 0;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ resourceId: builder.string().uuid(), incarnation: builder.string().uuid() });
  }

  async action({ input }: IServerActionPayload<TPublishMedia>): Promise<TArgs> {
    const { ok, status, said } = await hostDoor(this.site, MEDIA_PUBLISH_PATH, input);
    if (!ok || !said) throw new ContentError('MEDIA', doorRefusal(status, said));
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

  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository, @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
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
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
    const { ok, status, said } = await hostDoor(this.site, MEDIA_UPLOAD_PATH, { scopeId, name: kept.slice(0, 200), type, size: bytes.byteLength, sha256 });
    const place = said as { upload?: { method?: string; url?: string; headers?: Record<string, string> }; ticket?: string } | null;
    if (!ok || !place?.upload?.url || typeof place.ticket !== 'string') throw new ContentError('MEDIA', `no place for the file: ${doorRefusal(status, said)}`);
    const put = await fetch(place.upload.url, { method: place.upload.method ?? 'PUT', headers: place.upload.headers ?? {}, body: bytes });
    await put.body?.cancel();
    if (!put.ok) throw new ContentError('MEDIA', `the media store refused the file: ${put.status}`);
    const final = await hostDoor(this.site, MEDIA_COMPLETE_PATH, { ticket: place.ticket });
    if (!final.ok || typeof final.said?.reference !== 'string') throw new ContentError('MEDIA', doorRefusal(final.status, final.said));
    return { reference: final.said.reference, type, size: bytes.byteLength };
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
    @DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository,
    @DiInject(SITE_TOKEN) private readonly site: ISiteOfCall,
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

  protected run(asked: ISiteIconAsk) {
    return new SiteIconClient(this.site).set(asked).catch((error: unknown) => {
      if (error instanceof SiteIconMutationError) {
        if (error.status === 400) throw new ContentError('MEDIA', error.message);
        throw new ContentTransportError(error.status, error.message);
      }
      throw error;
    });
  }
}

/** the module's tools — what a site's MCP address offers of its content */

type TTargetTool = { name: string; target: IContentMutationTarget } & TKindArg;
const deleteResourceToken = token<TTargetTool, TArgs>('toolDeleteResource');
@DiServerAction(deleteResourceToken, { tool: { name: 'delete_resource' }, description: 'Deletes a managed page or prefab and its history. Use the exact target returned by a managed read or list.' })
class ToolDeleteResource extends ContentMutationAction<TTargetTool, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ name: schemas.entityName, target: mutationTargetSchema(builder), kind: schemas.contentKind.optional() });
  }

  protected async run({ target }: TTargetTool) {
    mutationValue(await this.mutations.delete({ target })); return { deleted: true, target };
  }
}
type TMoveTool = TTargetTool & { scopeId: string; newName?: string };
const moveResourceToken = token<TMoveTool, TArgs>('toolMoveResource');
@DiServerAction(moveResourceToken, { tool: { name: 'move_resource' }, description: 'Moves a managed resource to an explicit destination scope, optionally renaming it. Both source and destination must permit resource.move.' })
class ToolMoveResource extends ContentMutationAction<TMoveTool, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_MUTATIONS_TOKEN) private readonly mutations: IContentMutationPort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ name: schemas.entityName, target: mutationTargetSchema(builder), kind: schemas.contentKind.optional(), scopeId: builder.string().min(1).max(200), newName: schemas.entityName.optional() });
  }

  protected async run({ target, scopeId, newName }: TMoveTool) {
    return mutationValue(await this.mutations.move({ target, scopeId, ...(newName === undefined ? {} : { name: newName }) }));
  }
}
const publishedPrefabsToolToken = token<{ names?: string[] }, TArgs>('toolPublishedPrefabs');
@DiServerAction(publishedPrefabsToolToken, { tool: { name: 'published_prefabs' }, readOnly: true, description: 'Lists project prefabs already published in any scope. With explicit names returns only their published trees for reuse. Private metadata and drafts are never included.' })
class ToolPublishedPrefabs extends ContentAction<{ names?: string[] }, TArgs> {
  constructor(@DiInject(CONTENT_REPOSITORY_TOKEN) content: ContentRepository, @DiInject(CONTENT_REUSE_TOKEN) private readonly reuse: IContentReusePort) {
    super(content);
  }

  protected inputSchema(builder: ICreateSchema['builder'], schemas: ContentSchemas) {
    return builder.object({ names: builder.array(schemas.entityName).max(100).optional() });
  }

  protected async run(input: { names?: string[] }) {
    const result = await this.reuse.publishedPrefabs(input);
    return { namespace: result.namespace, prefabs: result.prefabs };
  }
}
export const CONTENT_TOOLS = [
  ToolPublishedPrefabs,
  ToolListScopes,
  ToolListPages,
  ToolReadPage,
  ToolReadNode,
  ToolListBlocks,
  ToolDescribeBlock,
  ToolCreateDraft,
  ToolDeleteResource,
  ToolMoveResource,
  ToolEditDraft,
  ToolCreatePage,
  ToolPublishPage,
  ToolDiscardDraft,
  ToolSaveDraft,
  ToolCreatePrefab,
  ToolSharePreview,
  ToolMediaUploadUrl,
  ToolFinalizeMedia,
  ToolPublishMedia,
  ToolUploadMediaFromUrl,
  ToolSetSiteIcon,
];
