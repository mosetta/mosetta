import type { IBlueprintNodeDoc, IPageDoc, IContentMutationTarget } from '@mosetta/content';
import { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH } from '@mosetta/content/media';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { isOutletReference, PREFAB_CANVAS_PATTERN, prefabReference, unitOf } from '@mosetta/content/units';
import { compareVersions, encodeVersion } from '@mosetta/content/versions';
import type { IMembership, IPerson, IUserRef } from '@mosetta/tenancy';
import { ProjectAllowances } from '@mosetta/server-action/access';
import { PREVIEW_SHARE_PATH } from '@mosetta/host-platform/internal';
import { McpToolError, PICTURES } from '../protocol/mcp';
import type { IMcpTool, IToolPicture } from '../protocol/mcp';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { TBlockSchemaOf } from '@mosetta/settings/check';
import { applyEdits, branchOf, countBlocks, fieldsOf, newBlocks, nodesOf, outlineOf, replacedPage } from '@mosetta/content/pageEdits';
import { photograph, readablePage, ScreenshotError } from '@mosetta/web-scout';
import type { IBrowserBinding, IPagePhotographer, IShot, TDevice } from '@mosetta/web-scout';
import { parsePreviewOverride } from '@mosetta/server/previewOverride';

// THE CONTENT TOOLS an assistant edits a site with — the editor's own content actions (the server
// module `content` of the editor distribution), called on the site's host AS the person whose
// token came in. The site's gate decides, exactly as for the editor in a browser: the tools hold no
// right of their own, and a site the person does not edit answers them 403.
//
// The model works the way the editor does: a page is changed in a DRAFT (a working copy), shown by
// its preview link, and goes live only when it is published. A draft carries a write sequence: a
// save names the sequence it read, and a save over somebody else's newer one is refused.

/** how the tools reach the platform's sites */
export interface ISiteReach {
  /** the domain shared sites live under: a site is `<site>.<domain>` */
  readonly projectsDomain: string;
  /** the person's sites */
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  /** a request to a site's host — the platform's own way there */
  fetch(request: Request): Promise<Response>;
  /** the full id of the editor's content module the sites run; null — no editor is deployed */
  contentModule(): Promise<string | null>;
  /** a browser that photographs pages; absent — the tools cannot see */
  readonly browser?: IPagePhotographer | IBrowserBinding | null;
}

export { SERVER_INSTRUCTIONS } from '../protocol/mcpInstructions';

const SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;
const PATTERN_RE = /^\/[^\s#]*$/;
const EDITOR_NAMESPACE = 'mosetta-editor';
/** an image fetched by the platform itself — larger files (videos) go through media_upload_url */
const FETCHED_MEDIA_MAX = 20 * 1024 * 1024;
/** a web page read for its words — larger is no article */
const WEB_PAGE_MAX = 5 * 1024 * 1024;

type TKind = 'pages' | 'prefabs';
type TArgs = Readonly<Record<string, unknown>>;

// ---- arguments ----

function stringArg(args: TArgs, key: string, re: RegExp, what: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !re.test(value)) throw new McpToolError(`${key}: ${what}`);
  return value;
}

const siteArg = (args: TArgs): string => stringArg(args, 'site', SITE_RE, 'a site name as list_sites gives it');
function scopeArg(args: TArgs): string {
  if (!ProjectAllowances.isId(args.scopeId)) throw new McpToolError('scopeId: an explicit scope ID from list_scopes');
  return args.scopeId;
}

const nameArg = (args: TArgs): string => stringArg(args, 'name', NAME_RE, 'a page name — lowerCamel letters and digits');
const draftArg = (args: TArgs): string => stringArg(args, 'draftId', DRAFT_ID_RE, 'a draft id as list_pages or create_draft gives it');


function kindArg(args: TArgs): TKind {
  if (args.kind === undefined) return 'pages';
  if (args.kind === 'pages' || args.kind === 'prefabs') return args.kind;
  throw new McpToolError('kind: pages or prefabs');
}

function intArg(args: TArgs, key: string, min: number): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < min) throw new McpToolError(`${key}: an integer of at least ${min}`);
  return value as number;
}

function deviceArg(args: TArgs): TDevice {
  if (args.device === undefined) return 'desktop';
  if (args.device === 'desktop' || args.device === 'mobile') return args.device;
  throw new McpToolError('device: desktop or mobile');
}

function objectArg(args: TArgs, key: string): Record<string, unknown> {
  const value = args[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new McpToolError(`${key}: an object`);
  return value as Record<string, unknown>;
}

function targetArg(args: TArgs): IContentMutationTarget {
  const target = objectArg(args, 'target');
  if (Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
    || typeof target.resourceId !== 'string' || !target.resourceId.length || target.resourceId.length > 512
    || typeof target.incarnation !== 'string' || !target.incarnation.length || target.incarnation.length > 512
    || !Number.isSafeInteger(target.accessVersion) || (target.accessVersion as number) < 1) {
    throw new McpToolError('target: the exact managed target returned by list_pages, read_page or creation');
  }
  return target as unknown as IContentMutationTarget;
}

// ---- schemas the tools show ----

const SITE = { type: 'string', description: 'the site, as list_sites names it' };
const SCOPE = { type: 'string', description: 'a resource scope ID from list_scopes; choose the target explicitly when creating a page or prefab' };
const NAME = { type: 'string', description: 'the page (or prefab) name, as list_pages names it' };
const KIND = { type: 'string', enum: ['pages', 'prefabs'], description: 'pages (default) or prefabs' };
const DRAFT = { type: 'string', description: 'the draft id' };
const TARGET = {
  type: 'object', description: 'the exact opaque resource target returned by list_pages, read_page or creation; pass it unchanged',
  properties: { resourceId: { type: 'string', minLength: 1, maxLength: 512 }, incarnation: { type: 'string', minLength: 1, maxLength: 512 }, accessVersion: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
  required: ['resourceId', 'incarnation', 'accessVersion'], additionalProperties: false,
};
const NODE = {
  type: 'object',
  description: 'a block node: {id (unique in the page), reference (a block reference from list_blocks), settings?, slot?, children: [nodes]}',
  required: ['id', 'reference', 'children'],
};

/** a block of a new tree: its id made when not given */
/** a look with draft blocks (build_draft): which blocks of which drafts */
const OVERRIDE = { type: 'string', description: 'blocks taken from drafts of the site\'s palette (build_draft): `<palette>.<block>:<draft>`, comma-separated, or a whole draft `<palette>:<draft>`' };

/** the override an argument names, in its one spelling — or none */
function overrideArg(args: TArgs): string | null {
  if (args.override === undefined) return null;
  const override = parsePreviewOverride(typeof args.override === 'string' ? args.override : null);
  if (!override) throw new McpToolError('override: `<palette>.<block>:<draft>`, comma-separated, or `<palette>:<draft>`');
  return override.key;
}

const NEW_NODE = {
  type: 'object',
  description: 'a block: {reference (from list_blocks), id?, settings?, slot?, children?: [blocks]}',
  required: ['reference'],
};

/** an open field of a prefab */
const FIELD = {
  type: 'object',
  description: 'an open field: {node: a block\'s id in the prefab, setting: one of its settings, label?: what the placement\'s form calls it}',
  required: ['node', 'setting'],
};

/**
 * The arguments a model meant: some models (OpenAI's) fill every property of a tool's schema and
 * leave the ones they do not mean empty — an empty string or null at the top is no argument
 */
export function meantArgs(args: TArgs): TArgs {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== '' && value !== null));
}

const schema = (properties: Record<string, unknown>, required: readonly string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

// ---- the working fields a draft keeps beside its content ----

/** the page as a model edits it: the content, no working fields (sequence, undo memory) */
function contentOf(doc: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { seq: _seq, createdAt: _createdAt, baseRev: _baseRev, title: _title, history: _history, redo: _redo, ...content } = doc;
  return content;
}

/** a fetched body, refused past `max` bytes — a file that names no length cannot fill the Worker's memory */
async function bytesUpTo(res: Response, max: number, refusal = 'the file is more than 20 MB; use media_upload_url'): Promise<ArrayBuffer> {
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
      throw new McpToolError(refusal);
    }
    chunks.push(value);
  }
  const buffer = new ArrayBuffer(size);
  const bytes = new Uint8Array(buffer);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return buffer;
}

/** what a preview names: a page's draft or published revision, a prefab's draft */
const previewTokenOf = (kind: TKind, name: string, draft: string): string => (kind === 'prefabs' ? `prefab.${name}.${draft}` : `${name}.${draft}`);

/** where a preview is opened: a page's own route, a prefab on an empty canvas */
const previewPathOf = (kind: TKind, pattern: unknown): string => (kind === 'prefabs' ? PREFAB_CANVAS_PATTERN : typeof pattern === 'string' ? pattern : '/');

/** a shared preview's lifetime when the tools hand one out with a draft — a day */
const PREVIEW_HOURS = 24;
/** how many settings issues a write names at most */
const ISSUES_SHOWN = 30;
/** how far down a page look_at_page goes, in screens */
const SCREENS_MAX = 30;

/** the latest version of each entry by `keyOf`, by the version `versionOf` reads */
/** the prefab every new page of a site starts from a copy of (the editor's pagePreset.ts) */
const PAGE_PRESET = 'pagePreset';

const firstPrefabIn = (node: IBlueprintNodeDoc): IBlueprintNodeDoc | null => {
  for (const child of node.children ?? []) {
    if (unitOf(child.reference)) return child;
    const inner = firstPrefabIn(child);
    if (inner) return inner;
  }
  return null;
};

const holdsOutlet = (node: IBlueprintNodeDoc): boolean => isOutletReference(node.reference) || (node.children ?? []).some(holdsOutlet);

/** a prefab of the site as list_blocks names it: how to place it, what a placement sets, whether it frames blocks */
function ownPrefabEntry(namespace: string, name: string, tree: IPageDoc | null): Record<string, unknown> {
  return {
    reference: prefabReference(namespace, name),
    of: 'this site',
    ...(name === PAGE_PRESET ? { note: 'the page preset: a new page starts from a copy of it — not placed' } : {}),
    ...(tree?.fields?.length ? { fields: tree.fields.map((f) => ({ node: f.node, setting: f.setting, label: f.label })) } : {}),
    ...(tree && holdsOutlet(tree) ? { frame: 'its outlet holds what a placement puts inside it (the placement\'s children)' } : {}),
  };
}

function latestBy<T>(entries: readonly T[], keyOf: (entry: T) => string, versionOf: (entry: T) => string): T[] {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    const held = latest.get(keyOf(entry));
    if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) latest.set(keyOf(entry), entry);
  }
  return [...latest.values()];
}

interface ICatalogEntry {
  readonly id: string;
  readonly reference: { readonly namespace: string; readonly name: string; readonly type: string; readonly version: string };
  readonly isRoot?: boolean;
  readonly internal?: boolean;
  readonly hasEditor?: boolean;
  /** the JSON Schema of the block's settings, when the block describes them */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** the block's page — what its sides say of it in doc comments, Markdown — where it is fetched from; absent: none */
  readonly docUrl?: string;
}

/** the most of a block's page describe_block passes on */
const DOC_CHARS_MAX = 24_000;

interface IListedPage {
  readonly name: string;
  readonly target: IContentMutationTarget;
  readonly meta: { readonly scopeId: string; readonly live: number | null; readonly locked?: boolean };
  readonly livePattern: string | null;
  readonly drafts: readonly { readonly id: string; readonly seq: number; readonly title?: string; readonly baseRev?: number; readonly createdAt: string; readonly pattern: string | null }[];
}

/** a call to a site's host as the person — its answer, or a failure the model can read */
export type TSiteCall = (site: string, path: string, body: unknown, method?: string) => Promise<Record<string, unknown>>;

export function siteCaller(reach: ISiteReach, caller: IPerson, credentials: Readonly<Record<string, string>>): TSiteCall {
  const origin = (site: string): string => `https://${site}.${reach.projectsDomain}`;
  return async function onSite(site: string, path: string, body: unknown, method?: string): Promise<Record<string, unknown>> {
    const res = await reach.fetch(new Request(`${origin(site)}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...credentials, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const text = await res.text();
    if (res.status === 403 && /not an editor|FORBIDDEN/.test(text)) throw new McpToolError(`${caller.login} does not edit ${site}`);
    if (res.status === 404 && /no site/i.test(text)) throw new McpToolError(`there is no site ${site}`);
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new McpToolError(`${site} answered ${res.status}: ${text.slice(0, 300)}`);
    }
    if (!res.ok) {
      const said = (answer as { error?: { message?: unknown } } | null)?.error?.message;
      throw new McpToolError(typeof said === 'string' ? said : `${site} answered ${res.status}`, answer);
    }
    return answer as Record<string, unknown>;
  };
}

function contentToolsOn(reach: ISiteReach, caller: IPerson, onSite: TSiteCall): IMcpTool[] {
  const origin = (site: string): string => `https://${site}.${reach.projectsDomain}`;
  /** one of the editor's content actions on the site; its domain failures come back as tool errors */
  async function content(site: string, action: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const module = await reach.contentModule();
    if (!module) throw new McpToolError('the editor is not deployed on this platform');
    const answer = await onSite(site, `/api/server-action/${module}/${action}`, input);
    if (answer.ok !== true) {
      const code = typeof answer.code === 'string' ? answer.code : 'FAILED';
      throw new McpToolError(`${code}: ${typeof answer.message === 'string' ? answer.message : action}`, answer.issues);
    }
    const { ok: _ok, ...result } = answer;
    return result;
  }

  /** the site's blocks as its catalog lists them, settings schemas included — read once for these tools */
  const catalogs = new Map<string, Promise<readonly ICatalogEntry[]>>();
  function componentsOf(site: string): Promise<readonly ICatalogEntry[]> {
    let held = catalogs.get(site);
    if (!held) {
      held = (content(site, 'listComponents', {}) as Promise<{ components: ICatalogEntry[] }>).then((answer) => answer.components);
      catalogs.set(site, held);
    }
    return held;
  }

  /** a block's page, fetched from where its catalog entry says (the public tile host); null — none, or not reachable */
  async function blockDoc(entry: ICatalogEntry): Promise<string | null> {
    if (!entry.docUrl) return null;
    try {
      const res = await fetch(entry.docUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const text = await res.text();
      return text.length > DOC_CHARS_MAX ? `${text.slice(0, DOC_CHARS_MAX)}\n\n… (the page goes on)` : text;
    } catch {
      return null;
    }
  }

  /** where a block reference's settings schema is: its own version's, else the newest version's that has one */
  async function schemasOf(site: string): Promise<TBlockSchemaOf> {
    return blockSchemas(await componentsOf(site));
  }

  /** what a write left wrong in the blocks' settings that was not wrong before it */
  async function newSettingsIssues(site: string, before: IPageDoc | null, after: IPageDoc): Promise<{ settingsIssues?: string[] }> {
    const schemaOf = await schemasOf(site);
    const lines = (page: IPageDoc): string[] => treeSettingsIssues(page, schemaOf).map(settingsIssueLine);
    const known = new Set(before ? lines(before) : []);
    const fresh = lines(after).filter((issue) => !known.has(issue));
    return fresh.length ? { settingsIssues: fresh.length > ISSUES_SHOWN ? [...fresh.slice(0, ISSUES_SHOWN), `… and ${fresh.length - ISSUES_SHOWN} more`] : fresh } : {};
  }

  async function siteRecord(site: string) {
    const membership = (await reach.sitesOf(caller)).find((m) => m.project.subdomain === site);
    if (!membership) throw new McpToolError(`${caller.login} has no site ${site}`);
    return membership.project;
  }

  /**
   * A link that shows the draft without signing in — the site signs it for the person, for a
   * while. A site that cannot sign one answers with the plain preview address (sign-in needed).
   */
  async function previewLink(site: string, kind: TKind, name: string, draft: string, pattern: unknown, hours = PREVIEW_HOURS): Promise<string> {
    const previewToken = previewTokenOf(kind, name, draft);
    const path = previewPathOf(kind, pattern);
    try {
      const { url } = await onSite(site, PREVIEW_SHARE_PATH, { previewToken, path, hours }) as { url: string };
      return url;
    } catch {
      return `${origin(site)}${path}?previewToken=${previewToken}`;
    }
  }

  /** the draft as it is stored: its content and the fields a save keeps */
  async function draftOf(site: string, kind: TKind, name: string, draftId: string) {
    const { draft, target } = await content(site, 'loadPageDraft', { name, draftId, kind }) as { draft: { doc: Record<string, unknown> }; target: IContentMutationTarget };
    return { doc: draft.doc, target };
  }

  const listSites: IMcpTool = {
    name: 'list_sites',
    title: 'Sites',
    description: 'The sites the person may edit: their names (the `site` every other tool takes), addresses and the namespace their own prefabs are referenced under.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true },
    async call() {
      return (await reach.sitesOf(caller))
        .filter((m) => m.project.status === 'active' && m.project.mode === 'shared')
        .map((m) => ({
          site: m.project.subdomain,
          address: origin(m.project.subdomain),
          ...(m.project.publicOrigin ? { publicAddress: m.project.publicOrigin } : {}),
          namespace: m.project.namespace,
          roles: [...new Set(m.grants.map((grant) => grant.roleId))],
        }));
    },
  };

  const listScopes: IMcpTool = {
    name: 'list_scopes',
    title: 'Resource scopes',
    description: 'The site\'s resource scopes and their stable IDs. Choose a scope explicitly when creating a page or prefab. Existing resources keep their saved scope.',
    inputSchema: schema({ site: SITE }, ['site']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const described = await onSite(site, PROJECT_INFO_PATH, undefined);
      const path = hostCapabilitiesOf(described.capabilities).scopes;
      if (!path) throw new McpToolError('This host does not provide resource scopes.');
      return onSite(site, path, undefined);
    },
  };

  const listPages: IMcpTool = {
    name: 'list_pages',
    title: 'Pages of a site',
    description: 'The pages (or prefabs) of a site: the live revision and its route, and the drafts open on each, with the seq a save must name.',
    inputSchema: schema({ site: SITE, kind: KIND, scopeId: SCOPE }, ['site']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const { pages } = await content(site, 'listPages', { kind: kindArg(args), ...(args.scopeId === undefined ? {} : { scopeId: scopeArg(args) }) }) as { pages: IListedPage[] };
      return pages.map((page) => ({
        name: page.name,
        target: page.target,
        scopeId: page.meta.scopeId,
        live: page.meta.live,
        ...(page.livePattern ? { route: page.livePattern } : {}),
        ...(page.meta.locked ? { locked: true } : {}),
        drafts: page.drafts.map((d) => ({
          draftId: d.id,
          seq: d.seq,
          ...(d.title ? { title: d.title } : {}),
          ...(d.pattern ? { route: d.pattern } : {}),
          ...(d.baseRev !== undefined ? { baseRev: d.baseRev } : {}),
          createdAt: d.createdAt,
        })),
      }));
    },
  };

  /** a page as a tool reads it: a draft (with the seq a change names) or a published revision */
  /** the root a new page (or prefab) gets — as the editor does: the site's own kind of root before the editor's generic one */
  async function pageRootOf(site: string): Promise<string> {
    const components = await componentsOf(site);
    const roots = latestBy(components.filter((c) => c.isRoot), (c) => `${c.reference.namespace}/${c.reference.name}`, (c) => c.reference.version);
    const root = (roots.find((c) => c.reference.namespace !== EDITOR_NAMESPACE) ?? roots[0])?.id ?? null;
    if (!root) throw new McpToolError('the site offers no page root — name one (root)');
    return root;
  }

  async function pageOf(site: string, kind: TKind, name: string, args: TArgs): Promise<{ doc: Record<string, unknown>; about: Record<string, unknown> }> {
    if (args.draftId !== undefined) {
      const draftId = draftArg(args);
      const { doc, target } = await draftOf(site, kind, name, draftId);
      return { doc, about: { name, target, draftId, seq: doc.seq, preview: await previewLink(site, kind, name, draftId, doc.pattern) } };
    }
    const rev = intArg(args, 'rev', 1);
    const { page, target } = await content(site, 'loadPage', { name, kind, ...(rev ? { rev } : {}) }) as { page: { rev: number; meta: { live: number | null }; doc: Record<string, unknown> }; target: IContentMutationTarget };
    return { doc: page.doc, about: { name, target, rev: page.rev, live: page.meta.live === page.rev } };
  }

  const readPage: IMcpTool = {
    name: 'read_page',
    title: 'Read a page',
    description: 'A page as it is live (or at a published revision), or one of its drafts. `format`: "outline" (default) — a block a line: its id, what it is, its settings in short, every reference with the words it leads to and where they are kept; "nodes" — every block as data: {id, block, reference, parent, slot?, depth, label?}, to find blocks and their ids without reading text; "full" — the whole document (large: small pages only). A draft comes with the seq the next edit names.',
    inputSchema: schema({ site: SITE, name: NAME, draftId: { ...DRAFT, description: 'a draft to read instead of the live page' }, rev: { type: 'integer', minimum: 1, description: 'a published revision (default: the live one)' }, format: { type: 'string', enum: ['outline', 'nodes', 'full'], description: 'outline (default), nodes (blocks as data) or full (the whole document)' }, full: { type: 'boolean', description: 'the same as format "full" — kept for older callers' }, kind: KIND }, ['site', 'name']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const { doc, about } = await pageOf(site, kindArg(args), name, args);
      const page = contentOf(doc);
      if (args.full === true || args.format === 'full') return { ...about, page };
      if (args.format === 'nodes') return { ...about, blocks: countBlocks(page as unknown as IPageDoc), nodes: nodesOf(page as unknown as IPageDoc) };
      return { ...about, blocks: countBlocks(page as unknown as IPageDoc), bytes: JSON.stringify(page).length, outline: outlineOf(page as unknown as IPageDoc) };
    },
  };

  const readNode: IMcpTool = {
    name: 'read_node',
    title: 'Read a block',
    description: 'One block of a page whole — its settings and everything under it, as stored — with each reference in its settings resolved: the words, by language, and the block and path they are kept at.',
    inputSchema: schema({ site: SITE, name: NAME, node: { type: 'string', description: 'the block id, as the outline shows it' }, draftId: { ...DRAFT, description: 'read it in a draft instead of the live page' }, rev: { type: 'integer', minimum: 1 }, kind: KIND }, ['site', 'name', 'node']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      if (typeof args.node !== 'string' || !args.node) throw new McpToolError('node: a block id as the outline shows it');
      const { doc, about } = await pageOf(site, kindArg(args), name, args);
      const { node, refs } = branchOf(contentOf(doc) as unknown as IPageDoc, args.node);
      return { ...about, node, ...(refs.length ? { refs } : {}) };
    },
  };

  const listBlocks: IMcpTool = {
    name: 'list_blocks',
    title: 'Blocks a site may place',
    description: 'What a page of the site can be built of: blocks (by the reference a node names, with a line on what each is — describe_block gives its settings, and its page where it is `documented`), prefabs of the libraries and of the site itself, and the page roots. Only the latest version of each is listed.',
    inputSchema: schema({ site: SITE }, ['site']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const [record, described, catalog, ownPrefabs] = await Promise.all([
        siteRecord(site),
        onSite(site, '/__mosetta__/project', undefined),
        content(site, 'listComponents', {}) as Promise<{ components: ICatalogEntry[]; prefabs?: { namespace: string; name: string; version: string; reference: string }[]; distributions?: { namespace: string; version: string; title: string; description?: string; internal?: boolean }[] }>,
        content(site, 'listPages', { kind: 'prefabs' }) as Promise<{ pages: IListedPage[] }>,
      ]);
      // the site's own prefabs whole: what a placement sets (its open fields), whether it frames blocks
      const livePrefabs = ownPrefabs.pages.filter((p) => p.meta.live !== null).map((p) => p.name);
      const trees = livePrefabs.length ? (await content(site, 'prefabTrees', { names: livePrefabs }) as { prefabs: { name: string; doc: IPageDoc }[] }).prefabs : [];
      const treeOf = new Map(trees.map((t) => [t.name, t.doc]));
      const disabled = new Set(Array.isArray(described.disabledDistributions) ? described.disabledDistributions as string[] : []);
      const offered = (namespace: string) => !disabled.has(namespace);
      const blocks = latestBy(catalog.components.filter((c) => !c.internal && offered(c.reference.namespace)), (c) => `${c.reference.namespace}/${c.reference.type}/${c.reference.name}`, (c) => c.reference.version)
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        blocks: blocks.filter((c) => !c.isRoot).map((c) => ({
          reference: c.id,
          distribution: c.reference.namespace,
          name: c.reference.name,
          ...(typeof c.settings?.description === 'string' ? { about: c.settings.description } : {}),
          // a block with a page of its own: describe_block tells what it is for, how it works, what goes wrong
          ...(c.docUrl ? { documented: true } : {}),
        })),
        roots: blocks.filter((c) => c.isRoot).map((c) => c.id),
        prefabs: [
          ...livePrefabs.map((name) => ownPrefabEntry(record.namespace, name, treeOf.get(name) ?? null)),
          ...latestBy((catalog.prefabs ?? []).filter((p) => offered(p.namespace) && p.namespace !== EDITOR_NAMESPACE), (p) => `${p.namespace}/${p.name}`, (p) => p.version)
            .map((p) => ({ reference: p.reference, of: p.namespace })),
        ],
        distributions: latestBy((catalog.distributions ?? []).filter((d) => !d.internal && offered(d.namespace)), (d) => d.namespace, (d) => d.version)
          .map((d) => ({ namespace: d.namespace, version: d.version, title: d.title, ...(d.description ? { description: d.description } : {}) })),
      };
    },
  };

  const describeBlock: IMcpTool = {
    name: 'describe_block',
    title: 'What a block takes',
    description: 'What a block is and what it keeps in its settings. `doc` is the block\'s own page, Markdown, when its author wrote one: what it is for, how it works, how to use it, what goes wrong. `settings` is the JSON Schema: every setting with what it does and the values it takes. A setting marked "bindable" may hold a reference to a translation instead of its value ({"$ref": "i18n/t51"}); `styles` sets CSS by the block\'s parts and states. Read it before writing a block\'s settings.',
    inputSchema: schema({
      site: SITE,
      reference: { type: 'string', description: 'the block, as list_blocks or an outline names it: _ns_mosetta-ui_t_component_n_card_v_0_0_5, or mosetta-ui/card for its newest version' },
    }, ['site', 'reference']),
    annotations: { readOnlyHint: true },
    async call(args) {
      const site = siteArg(args);
      const asked = stringArg(args, 'reference', /^\S{3,200}$/, 'a block reference from list_blocks, or <distribution>/<name>');
      const short = /^([a-z0-9][a-z0-9-]*)\/([a-z][A-Za-z0-9]*)$/.exec(asked);
      const entries = await componentsOf(site);
      const reference = short
        ? latestBy(entries.filter((e) => e.reference.namespace === short[1] && e.reference.name === short[2]), () => 'one', (e) => e.reference.version)[0]?.id
        : asked;
      const entry = entries.find((e) => e.id === reference);
      if (!reference || !entry) throw new McpToolError(`no block ${asked} on ${site} — list_blocks names them`);
      const [described, doc] = await Promise.all([schemasOf(site).then((schemaOf) => schemaOf(reference)), blockDoc(entry)]);
      if (!described && !doc) throw new McpToolError(`${asked} describes no settings and has no page — read a block of its kind on a page (read_node)`);
      return {
        reference,
        ...(doc ? { doc } : {}),
        ...(described ? { settings: described.schema } : {}),
        ...(!described || described.own ? {} : { note: `its version has no schema of its own: this is version ${described.version}'s` }),
      };
    },
  };

  const createPage: IMcpTool = {
    name: 'create_page',
    title: 'Create a page',
    description: 'A new page of the site, as its first draft — nothing goes live until publish_page. The root is the site\'s page root unless one is named. It starts as the site\'s pages do: from the site\'s page preset (its prefab pagePreset — the theme and whatever else every page has), the blocks you give in its outlet; a site without one, in the frame of its home page. Give the page\'s own blocks only. It renders on the server (edit_draft\'s ssr op says otherwise).',
    inputSchema: schema({
      site: SITE,
      name: { type: 'string', description: 'the new page\'s name: lowerCamel letters and digits, unique in the site' },
      scopeId: SCOPE,
      pattern: { type: 'string', description: 'the route, e.g. /about or /blog/{slug}' },
      meta: { type: 'object', description: 'head words: {title?, description?, image?, icon?, date?, category?, noindex?}' },
      children: { type: 'array', items: NODE, description: 'the page\'s blocks' },
      root: { type: 'string', description: 'a root reference from list_blocks (default: the site\'s page root)' },
      preset: { type: 'boolean', description: 'false: the blocks as given, without the site\'s page preset (default true)' },
    }, ['site', 'scopeId', 'name', 'pattern']),
    async call(args) {
      const site = siteArg(args);
      const scopeId = scopeArg(args);
      const name = nameArg(args);
      const pattern = stringArg(args, 'pattern', PATTERN_RE, 'a route starting with / — no spaces, no #');
      const root = typeof args.root === 'string' ? args.root : await pageRootOf(site);
      // rendered on the server, as the workbench assistant's new pages are: the words in the HTML,
      // the page in the sitemap (edit_draft's ssr op turns it off)
      const page: IPageDoc = {
        id: name,
        reference: root,
        pattern,
        ssr: true,
        children: (Array.isArray(args.children) ? args.children : []) as IPageDoc['children'],
        ...(args.meta !== undefined ? { meta: objectArg(args, 'meta') } : {}),
      };
      // the site's own rule for a new page — its preset — is the editor's: the same as its Create
      const { draftId, target, started, doc } = await content(site, 'createPage', { name, scopeId, page, preset: args.preset !== false }) as { draftId: string; target: IContentMutationTarget; started?: string; doc?: IPageDoc };
      const made = doc ?? (started ? (await draftOf(site, 'pages', name, draftId)).doc as unknown as IPageDoc : page);
      const [preview, issues] = await Promise.all([
        previewLink(site, 'pages', name, draftId, pattern),
        newSettingsIssues(site, null, made),
      ]);
      return {
        name,
        scopeId,
        target,
        draftId,
        seq: 1,
        preview,
        ...(started ? { started: started === 'pagePreset'
          ? 'from the site\'s page preset (prefab pagePreset): your blocks are in its outlet — read_page shows the whole page'
          : 'the site has no page preset: the page starts in the frame of its home page, your blocks inside it' } : {}),
        ...issues,
      };
    },
  };

  const createPrefab: IMcpTool = {
    name: 'create_prefab',
    title: 'Create a prefab',
    description: 'A new prefab of the site — blocks kept in one place and placed on many pages (a header, a footer, a contact card, a call to action) — as its first draft. It is placed once published (publish_page, kind "prefabs"). A placement shows the prefab as it is now: changing the prefab changes every page that places it. Its OPEN FIELDS are what each placement sets for itself (a title, a link, a picture): a block of the prefab by the id you gave it and one of its settings. An `outlet` block in it makes it a frame: a placement\'s own blocks go there. A prefab holds no other prefab.',
    inputSchema: schema({
      site: SITE,
      name: { type: 'string', description: 'the prefab\'s name: lowerCamel letters and digits, unique among the site\'s prefabs' },
      scopeId: SCOPE,
      children: { type: 'array', items: NEW_NODE, description: 'the prefab\'s blocks; give ids to the blocks its open fields name' },
      fields: { type: 'array', items: FIELD, description: 'its open fields (none: every placement is the same)' },
    }, ['site', 'scopeId', 'name', 'children']),
    async call(args) {
      const site = siteArg(args);
      const scopeId = scopeArg(args);
      const name = nameArg(args);
      const [root, record] = await Promise.all([pageRootOf(site), siteRecord(site)]);
      const holder: IPageDoc = { id: name, reference: root, pattern: PREFAB_CANVAS_PATTERN, children: [] };
      const tree: IPageDoc = { ...holder, children: newBlocks(args.children, holder, 'children') };
      // placed one level deep: a prefab inside a prefab would never be expanded (the page preset
      // is copied into pages, not placed — its prefabs become the page's)
      const nested = name === PAGE_PRESET ? null : firstPrefabIn(tree);
      if (nested) throw new McpToolError(`children: ${nested.id} is a prefab — a prefab holds no other prefab; put its blocks in, or place both on the page`);
      const fields = args.fields === undefined ? [] : fieldsOf(args.fields, tree, 'fields');
      const prefab: IPageDoc = fields.length ? { ...tree, fields } : tree;
      const { draftId, target } = await content(site, 'createPage', { name, scopeId, page: prefab, kind: 'prefabs' }) as { draftId: string; target: IContentMutationTarget };
      const reference = prefabReference(record.namespace, name);
      const [preview, issues] = await Promise.all([
        previewLink(site, 'prefabs', name, draftId, PREFAB_CANVAS_PATTERN),
        newSettingsIssues(site, null, prefab),
      ]);
      return {
        name,
        scopeId,
        target,
        draftId,
        seq: 1,
        reference,
        preview,
        outline: outlineOf(prefab),
        placing: `once published: insert {"reference":"${reference}"${fields.length ? ',"settings":{"fields":{"<block id>":{"<setting>":value}}}' : ''}} on a page draft`,
        ...issues,
      };
    },
  };

  const createDraft: IMcpTool = {
    name: 'create_draft',
    title: 'Open a draft',
    description: 'A new draft of an existing page, copied from its live revision (or another published one). Returns draftId and target; read_page explicitly for its seq, outline and preview.',
    inputSchema: schema({ site: SITE, name: NAME, target: TARGET, fromRev: { type: 'integer', minimum: 1, description: 'a published revision to start from (default: the live one)' }, kind: KIND }, ['site', 'name', 'target']),
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const target = targetArg(args);
      const kind = kindArg(args);
      const fromRev = intArg(args, 'fromRev', 1);
      const { draftId } = await content(site, 'createPageDraft', { name, target, kind, ...(fromRev ? { fromRev } : {}) }) as { draftId: string };
      return { name, target, draftId };
    },
  };

  const editDraft: IMcpTool = {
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
    inputSchema: schema({
      site: SITE,
      name: NAME,
      target: TARGET,
      draftId: DRAFT,
      seq: { type: 'integer', minimum: 1, description: 'the seq read with the draft' },
      ops: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', required: ['op'] }, description: 'the operations, in order' },
      kind: KIND,
    }, ['site', 'name', 'target', 'draftId', 'seq', 'ops']),
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const target = targetArg(args);
      const draftId = draftArg(args);
      const kind = kindArg(args);
      const seq = intArg(args, 'seq', 1)!;
      const { doc: stored, target: savedTarget } = await draftOf(site, kind, name, draftId);
      if (savedTarget?.resourceId !== target.resourceId || savedTarget.incarnation !== target.incarnation || savedTarget.accessVersion !== target.accessVersion) throw new McpToolError('CONFLICT: the resource changed — read it again');
      if (stored.seq !== seq) throw new McpToolError(`CONFLICT: the draft is at seq ${String(stored.seq)} — somebody saved after seq ${seq}; read it again`);
      const { page, done } = applyEdits(stored as unknown as IPageDoc, args.ops, kind);
      const { warnings } = await content(site, 'savePageDraft', { name, target, draftId, page: { ...page, seq: seq + 1 }, kind }) as { warnings: string[] };
      const [preview, issues] = await Promise.all([
        previewLink(site, kind, name, draftId, page.pattern),
        newSettingsIssues(site, stored as unknown as IPageDoc, page),
      ]);
      return {
        name, target, draftId, seq: seq + 1, done,
        preview,
        ...(warnings.length ? { warnings } : {}),
        ...issues,
      };
    },
  };

  const saveDraft: IMcpTool = {
    name: 'save_draft',
    title: 'Replace a draft',
    description: 'Replaces a draft\'s page with the one given — the whole tree, route and meta — as one step of its history. For a new layout of a small page; to change a part of a page use edit_draft. `seq` is the one last read; the save is refused when somebody saved after it. Unknown references come back as warnings — publishing refuses them.',
    inputSchema: schema({ site: SITE, name: NAME, target: TARGET, draftId: DRAFT, seq: { type: 'integer', minimum: 1, description: 'the seq read with the draft' }, page: { type: 'object', description: 'the page: {id, reference, pattern, meta?, settings?, children}' }, kind: KIND }, ['site', 'name', 'target', 'draftId', 'seq', 'page']),
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const target = targetArg(args);
      const draftId = draftArg(args);
      const kind = kindArg(args);
      const seq = intArg(args, 'seq', 1)!;
      const { doc: stored, target: savedTarget } = await draftOf(site, kind, name, draftId);
      if (savedTarget?.resourceId !== target.resourceId || savedTarget.incarnation !== target.incarnation || savedTarget.accessVersion !== target.accessVersion) throw new McpToolError('CONFLICT: the resource changed — read it again');
      if (stored.seq !== seq) throw new McpToolError(`CONFLICT: the draft is at seq ${String(stored.seq)} — somebody saved after seq ${seq}; read it again`);
      // the working fields stay the draft's own, and the replacement is a step of its history —
      // the workbench's Undo brings back the page the person had
      const next = {
        ...contentOf(objectArg(args, 'page')),
        createdAt: stored.createdAt,
        ...(stored.title !== undefined ? { title: stored.title } : {}),
        ...(stored.baseRev !== undefined ? { baseRev: stored.baseRev } : {}),
      } as unknown as IPageDoc;
      const page = { ...replacedPage(stored as unknown as IPageDoc, next), seq: seq + 1 };
      const { warnings } = await content(site, 'savePageDraft', { name, target, draftId, page, kind }) as { warnings: string[] };
      const [preview, issues] = await Promise.all([
        previewLink(site, kind, name, draftId, page.pattern),
        newSettingsIssues(site, stored as unknown as IPageDoc, page),
      ]);
      return {
        name, target, draftId, seq: seq + 1,
        preview,
        ...(warnings.length ? { warnings } : {}),
        ...issues,
      };
    },
  };

  const sharePreviewTool: IMcpTool = {
    name: 'share_preview',
    title: 'Share a preview',
    description: 'A link that shows a draft (or a published revision) to whoever opens it — read only, no sign-in, no account — until it expires: a day unless asked, a week at most. For showing work to somebody who does not edit the site. Every draft the tools hand out already comes with a day-long one. With `override`, the link shows some blocks taken from a draft build of the site\'s palette (build_draft) — on every page of the site the person opens from it.',
    inputSchema: schema({ site: SITE, name: NAME, draftId: { ...DRAFT, description: 'the draft to show' }, rev: { type: 'integer', minimum: 1, description: 'a published revision to show instead' }, hours: { type: 'integer', minimum: 1, maximum: 168, description: 'how long the link works (default 24)' }, kind: KIND, override: OVERRIDE }, ['site', 'name']),
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const kind = kindArg(args);
      const hours = intArg(args, 'hours', 1) ?? PREVIEW_HOURS;
      if (hours > 168) throw new McpToolError('hours: a week (168) at most');
      const { doc, about } = await pageOf(site, kind, name, args);
      const draft = typeof about.draftId === 'string' ? about.draftId : `r${String(about.rev)}`;
      const override = overrideArg(args);
      const answer = await onSite(site, PREVIEW_SHARE_PATH, { previewToken: previewTokenOf(kind, name, draft), path: previewPathOf(kind, doc.pattern), hours, ...(override ? { previewOverride: override } : {}) });
      return { name, ...(typeof about.draftId === 'string' ? { draftId: about.draftId } : { rev: about.rev }), url: answer.url, expiresAt: answer.expiresAt };
    },
  };

  const publishPage: IMcpTool = {
    name: 'publish_page',
    title: 'Publish a draft',
    description: 'Makes a draft the live page: the site\'s visitors see it at once. Only when the person asked for it. The draft is gone afterwards.',
    inputSchema: schema({ site: SITE, name: NAME, target: TARGET, draftId: DRAFT, title: { type: 'string', maxLength: 80, description: 'what this publication is called' }, kind: KIND }, ['site', 'name', 'target', 'draftId']),
    annotations: { destructiveHint: false, openWorldHint: true },
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const target = targetArg(args);
      const draftId = draftArg(args);
      const kind = kindArg(args);
      const title = typeof args.title === 'string' ? args.title.slice(0, 80) : undefined;
      const { live } = await content(site, 'publishPage', { name, target, draftId, kind, ...(title ? { title } : {}) }) as { live: number };
      return { name, target, live };
    },
  };

  const discardDraft: IMcpTool = {
    name: 'discard_draft',
    title: 'Discard a draft',
    description: 'Throws a draft away. The live page stays as it is.',
    inputSchema: schema({ site: SITE, name: NAME, target: TARGET, draftId: DRAFT, kind: KIND }, ['site', 'name', 'target', 'draftId']),
    annotations: { destructiveHint: true },
    async call(args) {
      const site = siteArg(args);
      const name = nameArg(args);
      const target = targetArg(args);
      const draftId = draftArg(args);
      await content(site, 'discardPageDraft', { name, target, draftId, kind: kindArg(args) });
      return { name, target, discarded: draftId };
    },
  };

  const mediaUploadUrl: IMcpTool = {
    name: 'media_upload_url',
    title: 'A place for a file',
    description: 'A short-lived PUT to private staging for one image or video (png, jpeg, gif, webp, avif up to 20 MB; mp4, webm up to 100 MB; no SVG). PUT the bytes with exactly the headers given, before expiresAtMs. This only fills private staging; call complete_media after PUT to save a private reference; publish_media is a separate permission-checked operation.',
    inputSchema: schema({ site: SITE, scopeId: SCOPE, name: { type: 'string', description: 'the file name' }, type: { type: 'string', description: 'its media type, e.g. image/png' }, size: { type: 'integer', minimum: 1, description: 'its size in bytes' }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA256 of the bytes in lowercase hex' } }, ['site', 'scopeId', 'name', 'type', 'size', 'sha256']),
    async call(args) {
      const site = siteArg(args);
      const name = stringArg(args, 'name', /^.{1,200}$/, 'a file name');
      const type = stringArg(args, 'type', /^[a-z]+\/[a-z0-9.+-]+$/, 'a media type');
      const size = intArg(args, 'size', 1)!;
      return onSite(site, MEDIA_UPLOAD_PATH, { scopeId: scopeArg(args), name, type, size, sha256: stringArg(args, 'sha256', /^[a-f0-9]{64}$/, 'a SHA256 hex digest') });
    },
  };

  const finalizeMedia: IMcpTool = {
    name: 'complete_media', title: 'Save uploaded media',
    description: 'After PUT, verifies actual bytes and content.edit in the saved scope, then returns a stable private reference. Use the original uploader continuation. The file remains private until publish_media.',
    inputSchema: schema({ site: SITE, ticket: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['site', 'ticket']),
    async call(args) {
      return onSite(siteArg(args), MEDIA_COMPLETE_PATH, { ticket: stringArg(args, 'ticket', /^[a-f0-9]{64}$/, 'the opaque media ticket') });
    },
  };

  const publishMedia: IMcpTool = { name: 'publish_media', title: 'Publish saved media', description: 'Publishes already saved immutable bytes with content.publish in their actual saved scope. Any authorized publisher can publish; content.read is not required.', inputSchema: schema({ site: SITE, resourceId: { type: 'string' }, incarnation: { type: 'string' } }, ['site', 'resourceId', 'incarnation']), async call(args) {
    return onSite(siteArg(args), MEDIA_PUBLISH_PATH, { resourceId: stringArg(args, 'resourceId', /^[a-f0-9-]{36}$/, 'a media resource ID'), incarnation: stringArg(args, 'incarnation', /^[a-f0-9-]{36}$/, 'the saved incarnation') });
  } };

  const uploadMediaFromUrl: IMcpTool = {
    name: 'upload_media_from_url',
    title: 'Copy an image in',
    description: 'Copies an image from a public address into the site\'s media store (png, jpeg, gif, webp, avif up to 20 MB) and returns a private resource reference for block settings. Publish the saved resource separately.',
    inputSchema: schema({ site: SITE, scopeId: SCOPE, source: { type: 'string', description: 'the image\'s https address' }, name: { type: 'string', description: 'the file name to keep (default: from the address)' } }, ['site', 'scopeId', 'source']),
    annotations: { openWorldHint: true },
    async call(args) {
      const site = siteArg(args);
      const source = stringArg(args, 'source', /^https?:\/\/\S+$/, 'an http(s) address');
      const fetched = await fetch(source, { redirect: 'follow' });
      if (!fetched.ok) throw new McpToolError(`${source} answered ${fetched.status}`);
      const declared = Number(fetched.headers.get('content-length') ?? '0');
      if (declared > FETCHED_MEDIA_MAX) throw new McpToolError(`the file is ${declared} bytes — more than 20 MB; use media_upload_url`);
      const bytes = await bytesUpTo(fetched, FETCHED_MEDIA_MAX);
      const type = (fetched.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      const name = typeof args.name === 'string' && args.name ? args.name.slice(0, 200) : decodeURIComponent(new URL(source).pathname.split('/').pop() || 'image');
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
      const place = await onSite(site, MEDIA_UPLOAD_PATH, { scopeId: scopeArg(args), name, type, size: bytes.byteLength, sha256 }) as { upload: { method: string; url: string; headers: Record<string, string> }; ticket: string };
      const put = await fetch(place.upload.url, { method: place.upload.method, headers: place.upload.headers, body: bytes });
      if (!put.ok) throw new McpToolError(`the media store refused the file: ${put.status}`);
      await put.body?.cancel();
      const final = await onSite(site, MEDIA_COMPLETE_PATH, { ticket: place.ticket }) as { reference: string; resourceId: string; incarnation: string };
      return { ...final, type, size: bytes.byteLength };
    },
  };

  const readWebPage: IMcpTool = {
    name: 'read_web_page',
    title: 'Read a web page',
    description: 'Reads a page of any public site — an article to carry over, say: its words as markdown (headings, paragraphs, lists, quotes, tables, links, pictures), its title, description, cover and language, and its pictures with their real addresses (copy them in with upload_media_from_url).',
    inputSchema: schema({ url: { type: 'string', description: 'the page\'s http(s) address' } }, ['url']),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async call(args) {
      const url = stringArg(args, 'url', /^https?:\/\/\S+$/, 'an http(s) address');
      let res: Response;
      try {
        res = await fetch(url, { redirect: 'follow', headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Mozilla/5.0 (compatible; mosetta-assistant)' }, signal: AbortSignal.timeout(15_000) });
      } catch (e) {
        throw new McpToolError(`${url} could not be read: ${(e as Error).message}`);
      }
      if (!res.ok) throw new McpToolError(`${url} answered ${res.status}`);
      const type = res.headers.get('content-type') ?? '';
      if (!/html|xml|text\/plain/i.test(type)) throw new McpToolError(`${url} is ${type || 'not a page'}, not a page to read`);
      const html = new TextDecoder().decode(await bytesUpTo(res, WEB_PAGE_MAX, 'the page is larger than 5 MB'));
      return readablePage(html, res.url || url);
    },
  };

  /** a file of the tools' own making kept in the site's media store; its private resource reference */
  async function keepMedia(site: string, scopeId: string, name: string, type: string, bytes: ArrayBuffer): Promise<string> {
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((one) => one.toString(16).padStart(2, '0')).join('');
    const place = await onSite(site, MEDIA_UPLOAD_PATH, { scopeId, name, type, size: bytes.byteLength, sha256 }) as { upload: { method: string; url: string; headers: Record<string, string> }; ticket: string };
    const put = await fetch(place.upload.url, { method: place.upload.method, headers: place.upload.headers, body: bytes });
    if (!put.ok) throw new McpToolError(`the media store refused the file: ${put.status}`);
    await put.body?.cancel();
    return (await onSite(site, MEDIA_COMPLETE_PATH, { ticket: place.ticket }) as { reference: string }).reference;
  }

  /**
   * Where a page of the site is seen as a visitor would see it: a draft by its preview, the live
   * page by a preview of its revision — both through a short shared link, so the browser needs no
   * sign-in (and passes a test installation closed to other addresses).
   */
  async function pageAddress(site: string, args: TArgs): Promise<{ link: string; shown: string }> {
    const kind = kindArg(args);
    const name = nameArg(args);
    let pattern: unknown;
    let version: string;
    if (args.draftId !== undefined) {
      const draftId = draftArg(args);
      pattern = (await draftOf(site, kind, name, draftId)).doc.pattern;
      version = draftId;
    } else {
      if (kind === 'prefabs') throw new McpToolError('a prefab is seen in a draft: name its draftId');
      const { page } = await content(site, 'loadPage', { name, kind }) as { page: { rev: number; doc: { pattern?: unknown } } };
      pattern = page.doc.pattern;
      version = `r${page.rev}`;
    }
    const path = args.path === undefined ? previewPathOf(kind, pattern) : stringArg(args, 'path', PATTERN_RE, 'the address to open, from /');
    if (/[{}:*[]/.test(path)) throw new McpToolError(`the route ${path} has parameters — name the address to open with path`);
    const override = overrideArg(args);
    const { url } = await onSite(site, PREVIEW_SHARE_PATH, { previewToken: previewTokenOf(kind, name, version), path, hours: 1, ...(override ? { previewOverride: override } : {}) }) as { url: string };
    return { link: url, shown: `${origin(site)}${path} (${args.draftId === undefined ? `live, revision ${version.slice(1)}` : `draft ${version}`}${override ? `, draft blocks ${override}` : ''})` };
  }

  const lookAtPage = (browser: IPagePhotographer | IBrowserBinding): IMcpTool => ({
    name: 'look_at_page',
    title: 'Look at a page',
    description: 'Shows how a page looks in a browser: a page of any public site by its address (url), or a page of this site — a draft (name + draftId) as it will look published, or the live page (name); with `override`, some of its blocks taken from a draft build of the site\'s palette (build_draft). Gives pictures: the first screen as a visitor sees it and the whole page small — the layout, the order of the parts, the colours; read the words with read_web_page or read_page. `screen: n` shows the n-th screen alone at full size, to look closer further down. Look at the original before carrying a page over, and at your draft after building or reshaping one.',
    inputSchema: schema({
      site: SITE,
      scopeId: SCOPE,
      url: { type: 'string', description: 'a page of any site, its http(s) address' },
      name: { ...NAME, description: 'a page (or prefab) of this site, in place of url' },
      draftId: { ...DRAFT, description: 'its draft to look at (default: the live page)' },
      kind: KIND,
      path: { type: 'string', description: 'the address to open when the page\'s route has parameters (/blog/my-post for /blog/{slug})' },
      device: { type: 'string', enum: ['desktop', 'mobile'], description: 'desktop (default, 1280 px wide) or mobile (390 px)' },
      screen: { type: 'integer', minimum: 1, maximum: SCREENS_MAX, description: 'one screen at full size: 2 is the one below the first' },
      override: OVERRIDE,
    }, ['site', 'scopeId']),
    annotations: { readOnlyHint: false, openWorldHint: true },
    async call(args) {
      const site = siteArg(args);
      const device = deviceArg(args);
      const screen = intArg(args, 'screen', 1) ?? 1;
      if (screen > SCREENS_MAX) throw new McpToolError(`screen: at most ${SCREENS_MAX}`);
      if ((args.url === undefined) === (args.name === undefined)) throw new McpToolError('name a page of this site (name) or of any site (url) — one of them');
      const url = args.url === undefined ? null : stringArg(args, 'url', /^https?:\/\/\S+$/, 'an http(s) address');
      const { link, shown } = url ? { link: url, shown: url } : await pageAddress(site, args);
      let shots: IShot[];
      try {
        shots = await photograph(browser, link, device, screen);
      } catch (e) {
        if (e instanceof ScreenshotError) throw new McpToolError(e.message);
        throw e;
      }
      const mark = crypto.randomUUID().slice(0, 8);
      const pictures: IToolPicture[] = [];
      for (const [index, shot] of shots.entries()) pictures.push({ ...shot, url: await keepMedia(site, scopeArg(args), `look-${mark}-${index + 1}.jpg`, shot.type, shot.bytes) });
      return {
        page: shown,
        device,
        pictures: pictures.map((picture) => ({ caption: picture.caption, reference: picture.url })),
        [PICTURES]: pictures,
      };
    },
  });

  return [
    listSites, listScopes, listPages, readPage, readNode, listBlocks, describeBlock, createPage, createPrefab, createDraft, editDraft, saveDraft, sharePreviewTool, publishPage, discardDraft, mediaUploadUrl, finalizeMedia, publishMedia, uploadMediaFromUrl, readWebPage,
    ...(reach.browser ? [lookAtPage(reach.browser)] : []),
  ].map((tool) => ({ ...tool, call: (args: TArgs) => tool.call(meantArgs(args)) }));
}

// ---- the editor's content module ----

/** the content module of the newest editor a platform catalog lists; null — none */
export function editorContentModuleOf(catalog: unknown): string | null {
  const editors = (Array.isArray(catalog) ? catalog as ICatalogEntry[] : [])
    .filter((e) => e?.reference?.type === 'distribution' && e.reference.namespace === EDITOR_NAMESPACE && typeof e.reference.version === 'string');
  const newest = latestBy(editors, () => EDITOR_NAMESPACE, (e) => e.reference.version)[0];
  return newest ? `_ns_${EDITOR_NAMESPACE}_t_server_n_content_v_${encodeVersion(newest.reference.version)}` : null;
}

const EDITOR_TTL_MS = 60_000;

/**
 * The editor's content module at the platform's newest editor — read off the platform's public
 * catalog and kept a minute: a released editor is what the tools call that much later.
 */
export function latestEditorContent(codeBase: string, fetchImpl: (url: string) => Promise<Response> = (url) => fetch(url)): () => Promise<string | null> {
  const catalogUrl = `${codeBase.endsWith('/') ? codeBase : `${codeBase}/`}modules.json`;
  let kept: { at: number; id: string | null } | null = null;
  return async () => {
    if (!kept || Date.now() - kept.at > EDITOR_TTL_MS) {
      const res = await fetchImpl(catalogUrl);
      if (!res.ok) throw new Error(`the platform's catalog: ${res.status}`);
      kept = { at: Date.now(), id: editorContentModuleOf(await res.json()) };
    }
    return kept.id;
  };
}

/**
 * The content tools, bound to the person — `credentials` are the headers that prove who they are
 * to the site (a platform token from a program, the site's own session from its workbench).
 */
export function contentTools(reach: ISiteReach, caller: IPerson, credentials: Readonly<Record<string, string>>): IMcpTool[] {
  const onSite = siteCaller(reach, caller, credentials);
  return contentToolsOn(reach, caller, onSite);
}
