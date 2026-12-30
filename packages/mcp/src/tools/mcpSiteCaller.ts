import { pageReferences } from '@mosetta/content';
import type { IContentMutationTarget, IPageDoc } from '@mosetta/content';
import { PREFAB_CANVAS_PATTERN } from '@mosetta/content/units';
import { compareVersions } from '@mosetta/content/versions';
import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { formatTileId, parseBlueprintRef } from '@mosetta/core/naming';
import type { IPerson, IProjectRecord } from '@mosetta/tenancy';
import { PREVIEW_SHARE_PATH } from '@mosetta/host-platform/internal';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { TBlockSchemaOf } from '@mosetta/settings/check';
import { McpProtocolError, McpToolError } from '../errors';
import { EDITOR_NAMESPACE, fetchLazySettings, PREVIEW_HOURS } from './mcpSiteModels';
import type {
  ICatalogEntry,
  IDraftReadOptions,
  IListedPage,
  IPageReadOptions,
  IPreviewLinkOptions,
  ISiteCallOptions,
  ISiteReach,
  TSiteCall,
} from './mcpSiteModels';
import { McpToolArgs } from './mcpToolSchemas';
import type { TContentKind, TToolArgs } from './mcpToolSchemas';

export { EDITOR_NAMESPACE, PREVIEW_HOURS };
export type {
  ICatalogEntry,
  IDraftReadOptions,
  IListedPage,
  IPageReadOptions,
  IPreviewLinkOptions,
  ISiteCallOptions,
  ISiteReach,
  TSiteCall,
};

const ISSUES_SHOWN = 30;
const EDITOR_TTL_MS = 60_000;

/**
 * Authenticated HTTP and content-module client for a site host, bound to one caller.
 * Caches per-site block catalogs across tool calls within the same MCP request and
 * provides shared helpers for preview links, draft reads, and schema diagnostics.
 */
export class McpSiteCaller {
  private readonly catalogs = new Map<string, Promise<readonly ICatalogEntry[]>>();

  private readonly settingsCache = new Map<string, Promise<Readonly<Record<string, unknown>> | null>>();

  constructor(
    readonly reach: ISiteReach,
    readonly caller: IPerson,
    private readonly credentials: Readonly<Record<string, string>>,
  ) {}

  readonly fetchPublic: typeof fetch = (input, init) => {
    if (!this.reach.publicFetch) return Promise.reject(new McpProtocolError('Public web transport is unavailable'));
    return this.reach.publicFetch(input, init);
  };

  /** Filters empty strings and nulls that models sometimes emit for optional schema fields. */
  static meantArgs(args: TToolArgs): TToolArgs {
    return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== '' && value !== null));
  }

  /** Strips draft working fields (`seq`, undo history, etc.) leaving editable page content. */
  static contentOf(doc: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const {
      seq: _seq,
      createdAt: _createdAt,
      baseRev: _baseRev,
      title: _title,
      history: _history,
      redo: _redo,
      ...content
    } = doc;
    return content;
  }

  /** Returns the latest version of each entry keyed by `keyOf`. */
  static latestBy<T>(
    entries: readonly T[],
    keyOf: (entry: T) => string,
    versionOf: (entry: T) => string,
  ): T[] {
    const latest = new Map<string, T>();
    for (const entry of entries) {
      const held = latest.get(keyOf(entry));
      if (!held || compareVersions(versionOf(entry), versionOf(held)) > 0) {
        latest.set(keyOf(entry), entry);
      }
    }
    return [...latest.values()];
  }

  static previewTokenOf(kind: TContentKind, name: string, draft: string): string {
    return kind === 'prefabs' ? `prefab.${name}.${draft}` : `${name}.${draft}`;
  }

  static previewPathOf(kind: TContentKind, pattern: unknown): string {
    return kind === 'prefabs' ? PREFAB_CANVAS_PATTERN : typeof pattern === 'string' ? pattern : '/';
  }

  /** Resolves the newest editor content module id from a platform `index.json` object. */
  static editorContentModuleOf(catalog: unknown): string | null {
    const index = parseStoreIndex(catalog);
    const latest = index?.palettes[EDITOR_NAMESPACE]?.latest;
    return latest ? formatTileId({ pkg: EDITOR_NAMESPACE, version: latest, tile: 'content', facet: 'server' }) : null;
  }

  /** Returns a cached lookup for the platform's newest editor content module id, refreshed once a minute. */
  static latestEditorContent(codeBase: string, fetchImpl: (url: string) => Promise<Response> = (url) => fetch(url)): () => Promise<string | null> {
    const base = codeBase.endsWith('/') ? codeBase : `${codeBase}/`;
    const catalogUrl = `${base}${STORE_INDEX_KEY}`;
    const editorUrl = base.endsWith('/projects/platform/') ? `${base.slice(0, -'platform/'.length)}editor/${STORE_INDEX_KEY}` : null;
    let kept: { at: number; id: string | null } | null = null;
    return async () => {
      if (kept && Date.now() - kept.at <= EDITOR_TTL_MS) return kept.id;
      const res = await fetchImpl(catalogUrl);
      if (!res.ok) throw McpProtocolError.catalogUnavailable(res.status);
      let id = McpSiteCaller.editorContentModuleOf(await res.json());
      if (!id && editorUrl) id = await fetchImpl(editorUrl).then((r) => (r.ok ? r.json().then(McpSiteCaller.editorContentModuleOf) : null)).catch(() => null);
      kept = { at: Date.now(), id };
      return id;
    };
  }

  origin(site: string): string {
    return `https://${McpToolArgs.siteName(site)}.${this.reach.projectsDomain}`;
  }

  /** Sends an authenticated request to a site host and returns its parsed JSON response. */
  async call(options: ISiteCallOptions): Promise<Record<string, unknown>> {
    const { site, path, body, method } = options;
    const res = await this.reach.fetch(new Request(`${this.origin(site)}${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...this.credentials,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const text = await res.text();
    if (res.status === 403 && /not an editor|FORBIDDEN/.test(text)) {
      throw new McpToolError(`${this.caller.login} does not edit ${site}`);
    }
    if (res.status === 404 && /no site/i.test(text)) {
      throw new McpToolError(`there is no site ${site}`);
    }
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
  }

  /** Sends an authenticated raw HTTP request to a site host without parsing JSON or following redirects. */
  fetchSite(site: string, path: string, method = 'GET'): Promise<Response> {
    return this.reach.fetch(new Request(`${this.origin(site)}${path}`, { method, headers: { ...this.credentials }, redirect: 'manual' }));
  }

  /** Exposes this caller as the legacy `TSiteCall` function callback. */
  asCallback(): TSiteCall {
    return (...[site, path, body, method]: Parameters<TSiteCall>): Promise<Record<string, unknown>> => (
      this.call({ site, path, body, method })
    );
  }

  /** Invokes one of the editor content module's server actions on the target site. */
  async content(site: string, action: string, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const module = await this.reach.contentModule();
    if (!module) throw new McpToolError('the editor is not deployed on this platform');
    const answer = await this.call({ site, path: `/api/server-action/${module}/${action}`, body: input });
    if (answer.ok !== true) {
      const code = typeof answer.code === 'string' ? answer.code : 'FAILED';
      throw new McpToolError(`${code}: ${typeof answer.message === 'string' ? answer.message : action}`, answer.issues);
    }
    const { ok: _ok, ...result } = answer;
    return result;
  }

  /** Returns the site's block catalog entries, cached for the lifetime of this caller. */
  componentsOf(site: string): Promise<readonly ICatalogEntry[]> {
    let held = this.catalogs.get(site);
    if (!held) {
      held = (this.content(site, 'listComponents', {}) as Promise<{ components: ICatalogEntry[] }>)
        .then((answer) => answer.components);
      this.catalogs.set(site, held);
    }
    return held;
  }

  async schemasOf(site: string, refs?: readonly string[]): Promise<TBlockSchemaOf> {
    const components = await this.componentsOf(site);
    const wanted = new Set<string>();
    for (const ref of refs ?? []) {
      wanted.add(ref);
      const parsed = parseBlueprintRef(ref);
      if (parsed) wanted.add(formatTileId(parsed));
    }
    const enriched = await Promise.all(components.map(async (entry) => {
      if (entry.settings !== undefined || !entry.settingsUrl) return entry;
      if (refs && !wanted.has(entry.id)) return entry;
      const settings = await fetchLazySettings(entry.settingsUrl, this.settingsCache, this.fetchPublic);
      return settings ? { ...entry, settings } : entry;
    }));
    return blockSchemas(enriched);
  }

  /** Computes settings validation issues introduced by a page mutation compared to `before`. */
  async newSettingsIssues(site: string, before: IPageDoc | null, after: IPageDoc): Promise<{ settingsIssues?: string[] }> {
    const refs = [...new Set([...pageReferences(after), ...(before ? pageReferences(before) : [])])];
    const schemaOf = await this.schemasOf(site, refs);
    const lines = (page: IPageDoc): string[] => treeSettingsIssues(page, schemaOf).map(settingsIssueLine);
    const known = new Set(before ? lines(before) : []);
    const fresh = lines(after).filter((issue) => !known.has(issue));
    if (!fresh.length) return {};
    return {
      settingsIssues: fresh.length > ISSUES_SHOWN
        ? [...fresh.slice(0, ISSUES_SHOWN), `… and ${fresh.length - ISSUES_SHOWN} more`]
        : fresh,
    };
  }

  async siteRecord(site: string): Promise<IProjectRecord> {
    const membership = (await this.reach.sitesOf(this.caller)).find((entry) => entry.project.subdomain === site);
    if (!membership) throw new McpToolError(`${this.caller.login} has no site ${site}`);
    return membership.project;
  }

  /** Selects the site's preferred page root component, preferring the site's own over the editor's. */
  async pageRootOf(site: string): Promise<string> {
    const components = await this.componentsOf(site);
    const roots = McpSiteCaller.latestBy(
      components.filter((component) => component.isRoot && (!component.internal || component.reference.namespace === EDITOR_NAMESPACE)),
      (component) => `${component.reference.namespace}/${component.reference.name}`,
      (component) => component.reference.version,
    );
    const root = (roots.find((component) => component.reference.namespace !== EDITOR_NAMESPACE) ?? roots[0])?.id ?? null;
    if (!root) throw new McpToolError('the site offers no page root — name one (root)');
    return root;
  }

  /** Builds a shared preview URL for a draft; falls back to a plain preview URL if signing fails. */
  async previewLink(options: IPreviewLinkOptions): Promise<string> {
    const previewToken = McpSiteCaller.previewTokenOf(options.kind, options.name, options.draft);
    const path = McpSiteCaller.previewPathOf(options.kind, options.pattern);
    const hours = options.hours ?? PREVIEW_HOURS;
    try {
      const { url } = await this.call({
        site: options.site,
        path: PREVIEW_SHARE_PATH,
        body: { previewToken, path, hours },
      }) as { url: string };
      return url;
    } catch {
      // fallback: sites without share-link signing still serve authenticated preview URLs
      return `${this.origin(options.site)}${path}?previewToken=${previewToken}`;
    }
  }

  async draftOf(options: IDraftReadOptions): Promise<{ doc: Record<string, unknown>; target: IContentMutationTarget }> {
    const { draft, target } = await this.content(options.site, 'loadPageDraft', {
      name: options.name,
      draftId: options.draftId,
      kind: options.kind,
    }) as { draft: { doc: Record<string, unknown> }; target: IContentMutationTarget };
    return { doc: draft.doc, target };
  }

  async pageOf(options: IPageReadOptions): Promise<{ doc: Record<string, unknown>; about: Record<string, unknown> }> {
    const { site, kind, name, args } = options;
    if (args.draftId !== undefined) {
      const draftId = McpToolArgs.draft(args);
      const { doc, target } = await this.draftOf({ site, kind, name, draftId });
      const preview = await this.previewLink({ site, kind, name, draft: draftId, pattern: doc.pattern });
      return { doc, about: { name, target, draftId, seq: doc.seq, preview } };
    }
    const rev = McpToolArgs.int(args, 'rev', 1);
    const { page, target } = await this.content(site, 'loadPage', {
      name,
      kind,
      ...(rev ? { rev } : {}),
    }) as {
      page: { rev: number; meta: { live: number | null }; doc: Record<string, unknown> };
      target: IContentMutationTarget;
    };
    return { doc: page.doc, about: { name, target, rev: page.rev, live: page.meta.live === page.rev } };
  }
}
