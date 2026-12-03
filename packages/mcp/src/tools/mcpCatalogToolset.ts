import type { IBlueprintNodeDoc, IPageDoc } from '@mosetta/content';
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { isOutletReference, prefabReference } from '@mosetta/content/units';
import { formatBlueprintRef, formatTileId, isValidPackageName, parseBlueprintRef } from '@mosetta/core/naming';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import { McpSiteCaller } from './mcpSiteCaller';
import { EDITOR_NAMESPACE, PAGE_PRESET } from './mcpSiteModels';
import type { ICatalogEntry, IListedPage } from './mcpSiteModels';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

/** Maximum characters returned from a block's fetched documentation page. */
const DOC_CHARS_MAX = 24_000;
const { SITE } = MCP_TOOL_SCHEMAS;
const SHORT_TILE_RE = /^[a-zA-Z0-9][A-Za-z0-9_-]*(?:\/[a-zA-Z0-9][A-Za-z0-9_-]*)*$/;

function parseShortBlockRef(asked: string): { readonly pkg: string; readonly tile: string } | null {
  let pkgEnd = asked.indexOf('/');
  if (asked.startsWith('@') && pkgEnd > 0) pkgEnd = asked.indexOf('/', pkgEnd + 1);
  if (pkgEnd <= 0) return null;
  const pkg = asked.slice(0, pkgEnd);
  const tile = asked.slice(pkgEnd + 1);
  if (!isValidPackageName(pkg) || !SHORT_TILE_RE.test(tile) || tile.split('/').some((s) => s === '.' || s === '..')) return null;
  return { pkg, tile };
}

function holdsOutlet(node: IBlueprintNodeDoc): boolean {
  return isOutletReference(node.reference) || (node.children ?? []).some(holdsOutlet);
}

function ownPrefabEntry(namespace: string, name: string, tree: IPageDoc | null): Record<string, unknown> {
  return {
    reference: prefabReference(namespace, name),
    of: 'this site',
    ...(name === PAGE_PRESET ? { note: 'the page preset: a new page starts from a copy of it — not placed' } : {}),
    ...(tree?.fields?.length
      ? { fields: tree.fields.map((field) => ({ node: field.node, setting: field.setting, label: field.label })) }
      : {}),
    ...(tree && holdsOutlet(tree)
      ? { frame: 'its outlet holds what a placement puts inside it (the placement\'s children)' }
      : {}),
  };
}

interface IComponentCatalogResponse {
  readonly components: ICatalogEntry[];
  readonly prefabs?: { readonly namespace: string; readonly name: string; readonly version: string; readonly reference: string }[];
  readonly distributions?: { readonly namespace: string; readonly version: string; readonly title: string; readonly description?: string; readonly internal?: boolean }[];
}

function summarizeBlocks(
  catalog: IComponentCatalogResponse,
  offered: (namespace: string) => boolean,
): { readonly blocks: Record<string, unknown>[]; readonly roots: string[] } {
  const latest = McpSiteCaller.latestBy(
    catalog.components.filter((component) => !component.internal && offered(component.reference.namespace)),
    (component) => `${component.reference.namespace}/${component.reference.type}/${component.reference.name}`,
    (component) => component.reference.version,
  ).sort((left, right) => left.id.localeCompare(right.id));
  return {
    blocks: latest.filter((component) => !component.isRoot).map((component) => {
      const about = component.summary ?? (typeof component.settings?.description === 'string' ? component.settings.description : undefined);
      return {
        reference: component.id,
        distribution: component.reference.namespace,
        name: component.reference.name,
        ...(about ? { about } : {}),
        ...(component.docUrl ? { documented: true } : {}),
      };
    }),
    roots: latest.filter((component) => component.isRoot).map((component) => component.id),
  };
}

function summarizeDistributions(
  catalog: IComponentCatalogResponse,
  offered: (namespace: string) => boolean,
): Record<string, unknown>[] {
  return McpSiteCaller.latestBy(
    (catalog.distributions ?? []).filter((distribution) => !distribution.internal && offered(distribution.namespace)),
    (distribution) => distribution.namespace,
    (distribution) => distribution.version,
  ).map((distribution) => ({
    namespace: distribution.namespace,
    version: distribution.version,
    title: distribution.title,
    ...(distribution.description ? { description: distribution.description } : {}),
  }));
}

async function fetchBlockDoc(entry: ICatalogEntry, publicFetch: typeof fetch): Promise<string | null> {
  if (!entry.docUrl) return null;
  try {
    const res = await publicFetch(entry.docUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > DOC_CHARS_MAX ? `${text.slice(0, DOC_CHARS_MAX)}\n\n… (the page goes on)` : text;
  } catch {
    // fallback: unreachable tile documentation is optional when describing a block
    return null;
  }
}

/**
 * MCP toolset for discovering editable sites, resource scopes, available blocks/prefabs,
 * and block settings schemas + documentation.
 */
export class McpCatalogToolset {
  constructor(private readonly site: McpSiteCaller) {}

  tools(): IMcpTool[] {
    return [
      this.listSitesTool(),
      this.listScopesTool(),
      this.listBlocksTool(),
      this.describeBlockTool(),
    ];
  }

  private listSitesTool(): IMcpTool {
    return {
      name: 'list_sites',
      title: 'Sites',
      description: 'The sites the person may edit: their names (the `site` every other tool takes), addresses and the namespace their own prefabs are referenced under.',
      inputSchema: McpToolArgs.schema({}),
      annotations: { readOnlyHint: true },
      call: () => this.listSites(),
    };
  }

  private async listSites(): Promise<unknown> {
    return (await this.site.reach.sitesOf(this.site.caller))
      .filter((membership) => membership.project.status === 'active' && membership.project.mode === 'shared')
      .map((membership) => ({
        site: membership.project.subdomain,
        address: this.site.origin(membership.project.subdomain),
        ...(membership.project.publicOrigin ? { publicAddress: membership.project.publicOrigin } : {}),
        namespace: membership.project.namespace,
        roles: [...new Set(membership.grants.map((grant) => grant.roleId))],
      }));
  }

  private listScopesTool(): IMcpTool {
    return {
      name: 'list_scopes',
      title: 'Resource scopes',
      description: 'The site\'s resource scopes and their stable IDs. Choose a scope explicitly when creating a page or prefab. Existing resources keep their saved scope.',
      inputSchema: McpToolArgs.schema({ site: SITE }, ['site']),
      annotations: { readOnlyHint: true },
      call: (args) => this.listScopes(args),
    };
  }

  private async listScopes(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const described = await this.site.call({ site, path: PROJECT_INFO_PATH });
    const path = hostCapabilitiesOf(described.capabilities).scopes;
    if (!path) throw new McpToolError('This host does not provide resource scopes.');
    return this.site.call({ site, path });
  }

  private listBlocksTool(): IMcpTool {
    return {
      name: 'list_blocks',
      title: 'Blocks a site may place',
      description: 'What a page of the site can be built of: blocks (by the reference a node names, with a line on what each is — describe_block gives its settings, and its page where it is `documented`), prefabs of the libraries and of the site itself, and the page roots. Only the latest version of each is listed.',
      inputSchema: McpToolArgs.schema({ site: SITE }, ['site']),
      annotations: { readOnlyHint: true },
      call: (args) => this.listBlocks(args),
    };
  }

  private async listBlocks(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const [record, described, catalog, ownPrefabs] = await Promise.all([
      this.site.siteRecord(site),
      this.site.call({ site, path: PROJECT_INFO_PATH }),
      this.site.content(site, 'listComponents', {}) as unknown as Promise<IComponentCatalogResponse>,
      this.site.content(site, 'listPages', { kind: 'prefabs' }) as Promise<{ pages: IListedPage[] }>,
    ]);
    const livePrefabs = ownPrefabs.pages.filter((page) => page.meta.live !== null).map((page) => page.name);
    const trees = livePrefabs.length
      ? (await this.site.content(site, 'prefabTrees', { names: livePrefabs }) as { prefabs: { name: string; doc: IPageDoc }[] }).prefabs
      : [];
    const treeOf = new Map(trees.map((tree) => [tree.name, tree.doc]));
    const disabled = new Set(Array.isArray(described.disabledDistributions) ? described.disabledDistributions as string[] : []);
    const offered = (namespace: string): boolean => !disabled.has(namespace);
    const { blocks, roots } = summarizeBlocks(catalog, offered);
    const libraryPrefabs = McpSiteCaller.latestBy(
      (catalog.prefabs ?? []).filter((prefab) => offered(prefab.namespace) && prefab.namespace !== EDITOR_NAMESPACE),
      (prefab) => `${prefab.namespace}/${prefab.name}`,
      (prefab) => prefab.version,
    ).map((prefab) => ({ reference: prefab.reference, of: prefab.namespace }));
    return {
      blocks,
      roots,
      prefabs: [...livePrefabs.map((name) => ownPrefabEntry(record.namespace, name, treeOf.get(name) ?? null)), ...libraryPrefabs],
      distributions: summarizeDistributions(catalog, offered),
    };
  }

  private describeBlockTool(): IMcpTool {
    return {
      name: 'describe_block',
      title: 'What a block takes',
      description: 'What a block is and what it keeps in its settings. `doc` is the block\'s own page, Markdown, when its author wrote one: what it is for, how it works, how to use it, what goes wrong. `settings` is the JSON Schema: every setting with what it does and the values it takes. A setting marked "bindable" may hold a reference to a translation instead of its value ({"$ref": "i18n/t51"}); `styles` sets CSS by the block\'s parts and states. Read it before writing a block\'s settings.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        reference: {
          type: 'string',
          description: 'the block, as list_blocks or an outline names it: @mosetta/ui-kit-react@0.0.5/card/component, or @mosetta/ui-kit-react/card for its newest version',
        },
      }, ['site', 'reference']),
      annotations: { readOnlyHint: true },
      call: (args) => this.describeBlock(args),
    };
  }

  private async describeBlock(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const asked = McpToolArgs.stringArg(args, 'reference', {
      pattern: /^\S{3,200}$/,
      expected: 'a block reference from list_blocks, or <distribution>/<name>',
    });
    const bp = parseBlueprintRef(asked);
    const short = bp ? null : parseShortBlockRef(asked);
    const entries = await this.site.componentsOf(site);
    const entry = bp
      ? entries.find((candidate) => candidate.id === formatBlueprintRef(bp) || candidate.id === formatTileId(bp))
      : short
        ? McpSiteCaller.latestBy(
          entries.filter((candidate) => candidate.reference.namespace === short.pkg && candidate.reference.name === short.tile),
          () => 'one',
          (candidate) => candidate.reference.version,
        )[0]
        : entries.find((candidate) => candidate.id === asked);
    const reference = entry?.id;
    if (!reference || !entry) throw new McpToolError(`no block ${asked} on ${site} — list_blocks names them`);
    const [described, doc] = await Promise.all([
      this.site.schemasOf(site, [reference]).then((schemaOf) => schemaOf(reference)),
      fetchBlockDoc(entry, this.site.fetchPublic),
    ]);
    if (!described && !doc) {
      throw new McpToolError(`${asked} describes no settings and has no page — read a block of its kind on a page (read_node)`);
    }
    return {
      reference,
      ...(doc ? { doc } : {}),
      ...(described ? { settings: described.schema } : {}),
      ...(!described || described.own ? {} : { note: `its version has no schema of its own: this is version ${described.version}'s` }),
    };
  }
}
