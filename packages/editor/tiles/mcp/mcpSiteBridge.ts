// Resolves site-offered palette MCP tools and content instruction rules over SITE_TOKEN.
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { ActionMcpToolsServer, JoinedMcpServer, moduleParts, paletteToolIdOf, textResult } from '@mosetta/server-action/mcp';
import type { IMcpServer, IOfferingModule } from '@mosetta/server-action/mcp';
import { heldRolePalettes, roleRoutesOf } from '../content/roleRoutes';
import type { IRolePalette, ITakenService } from '../content/roleRoutes';

/**
 * How the editor's content tools are worked with — what the assistant is told when no palette that
 * serves tools of its own says it (the assistant's palette tells it all, these included).
 */
const CONTENT_RULES = `This site is built of blocks. A page is a tree of blocks: {id, reference, settings?, slot?, children}; its root carries the route and the head words (meta). PREFABS are the site's reusable parts, kept in one place and placed on many pages.

Work like the editor does: never change a live page directly. Open a draft (create_draft, or create_page for a new page), change it, and publish_page only when the person asks for it; discard_draft throws away a draft nobody needs. Read a page as an OUTLINE (read_page): a block a line with its id and settings in short; read_node gives one block whole. Texts are often REFERENCES to a translation block — the outline says where their words live, by language: changing the original-language text of a translated value drops its translations unless you write the whole by-language map in one operation.

Change a draft with edit_draft: small operations by block id — never rewrite a whole page to change a part of it (save_draft replaces a small page whole). Every edit names the seq it read; a refused edit means somebody else saved meanwhile — read again. Before writing a block's settings, read what it takes with describe_block (list_blocks names the blocks); edits answer with settingsIssues — the change is saved, fix what they name.

When a part repeats across pages, make it a prefab (create_prefab) rather than copying blocks; publish it (publish_page, kind "prefabs") before placing it. Every draft comes with a day-long preview link; share_preview makes one for up to a week. Pictures come in with upload_media_from_url (from an address) or media_upload_url (a place to PUT a file).

The site's notes are its memory across conversations (read_notes, edit_notes): keep them short and true — what the site is and for whom, what was decided and why. read_journal says what changed lately; list_resources, what the site links from outside.`;

/** The editor's content tools, by name — the rules above are theirs. */
const CONTENT_TOOL_NAMES = new Set([
  'list_scopes', 'list_pages', 'read_page', 'read_node', 'list_blocks', 'describe_block', 'create_draft', 'edit_draft', 'save_draft', 'create_page', 'create_prefab',
  'publish_page', 'discard_draft', 'share_preview', 'media_upload_url', 'upload_media_from_url',
]);

// Previously installed assistant releases must not reintroduce a disabled service.
const ACTION_ONLY = new Set([
  'check_code', 'build_draft', 'release_code', 'telemetry_schema', 'telemetry_query',
  'site_health', 'lookup_trace', 'list_dashboards', 'save_dashboard',
]);

/** Discovers palette-hosted MCP tool servers and fallback content instructions for a site call. */
export class McpSiteToolBridge {
  constructor(private readonly site: ISiteOfCall) {}

  /** Queries a JSON route on this site as the caller; returns null when refused or non-JSON. */
  async askJson<T>(path: string, init: RequestInit = {}): Promise<T | null> {
    try {
      const res = await this.site.fetch(path, { ...init, headers: { accept: 'application/json', ...init.headers } });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      return await res.json() as T;
    } catch {
      // fallback: caller may lack access or optional discovery endpoint may be absent on this host
      return null;
    }
  }

  /** Palettes serving their own assistant tools: taken remote services first, then site-held code palettes. */
  async toolPalettes(): Promise<{ brand: string; route: string }[]> {
    const info = await this.askJson<{ capabilities?: unknown; disabledDistributions?: unknown }>(PROJECT_INFO_PATH);
    const services = hostCapabilitiesOf(info?.capabilities).services;
    const disabled = Array.isArray(info?.disabledDistributions) ? info.disabledDistributions.filter((n): n is string => typeof n === 'string') : [];
    const [taken, listing] = await Promise.all([
      services ? this.askJson<{ services?: ITakenService[] }>(services) : null,
      this.askJson<{ modules?: IOfferingModule[] }>('/api/server-action/'),
    ]);
    const takenServices = Array.isArray(taken?.services) ? taken.services : [];
    const content = (listing?.modules ?? []).find(({ module, actions }) => moduleParts(module).name === 'content' && actions.some((action) => action.name === 'paletteRoles'));
    const catalog = content
      ? await this.askJson<{ ok?: boolean; palettes?: { palette: string; version: string; workbench: IRolePalette['workbench'] }[] }>(serverActionRoute(content.module, 'paletteRoles'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      : null;
    const held = catalog?.ok && Array.isArray(catalog.palettes) ? heldRolePalettes(catalog.palettes, disabled, takenServices) : [];
    return roleRoutesOf([...takenServices, ...held], 'tools');
  }

  /** Lazily joins MCP servers offered by site palettes, filtered to `only` when set. */
  paletteTools(only: readonly string[] | null): IMcpServer {
    const origin = this.site.origin;
    const callback: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      return this.site.fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: request.signal });
    };
    let found: Promise<IMcpServer> | null = null;
    const server = (): Promise<IMcpServer> => (found ??= this.toolPalettes()
      .catch(() => [])
      .then((palettes) => new JoinedMcpServer('palettes', palettes.map(({ brand, route }) => {
        const prefix = paletteToolIdOf(brand, '');
        const named = only ? new Set(only.flatMap((id) => (id.startsWith(prefix) ? [id.slice(prefix.length)] : []))) : null;
        return new ActionMcpToolsServer(`${origin}${route}`, { name: brand, fetch: callback, only: named });
      }))));
    return {
      name: 'palettes',
      async instructions() {
        const { instructions } = await server();
        return typeof instructions === 'function' ? instructions() : instructions;
      },
      tools: async () => (await (await server()).tools()).filter((tool) => !ACTION_ONLY.has(tool.name)),
      call: async (name, args) => ACTION_ONLY.has(name) ? textResult('Unavailable tool', true) : (await server()).call(name, args),
    };
  }

  /** Supplies editor content rules when content tools are exposed and no palette supplies its own rules. */
  contentRulesServer(actions: IMcpServer, palettes: IMcpServer): IMcpServer {
    return {
      name: 'rules',
      async instructions() {
        const [own, theirs] = await Promise.all([actions.tools(), palettes.tools()]);
        return !theirs.length && own.some((tool) => CONTENT_TOOL_NAMES.has(tool.name)) ? CONTENT_RULES : undefined;
      },
      tools: () => Promise.resolve([]),
      call: (tool) => Promise.resolve(textResult(`no tool ${tool} here`, true)),
    };
  }
}
