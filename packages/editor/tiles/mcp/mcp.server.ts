// A site's MCP endpoint discovers and calls tools through its invocation's SITE_TOKEN.
// The trusted host retains credentials and bounds each callback; actions retain their own
// authorization checks. Endpoint settings choose the advertised name, tools and sign-in policy.
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerEndpoint, defineServerSide, ServerEndpoint, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerEndpointCall } from '@mosetta/server-action/server';
import { actionMcpTools, joinedMcpServers, moduleParts, paletteToolIdOf, serveMcp, signInFirst, siteActionTools, textResult } from '@mosetta/server-action/mcp';
import type { IMcpServer, IOfferingModule } from '@mosetta/server-action/mcp';
import type { z as Z } from 'zod';
import { heldRolePalettes, roleRoutesOf } from '../content/roleRoutes';
import type { IRolePalette, ITakenService } from '../content/roleRoutes';
import type { IMcpSettings } from './mcpCommon';

const settingsSchema = (z: typeof Z) => z.object({
  title: z.string().max(80).optional().describe('The name the assistant shows the connector by — the site\'s address when empty'),
  instructions: z.string().max(4000).optional().describe('What the assistant is told about the site, besides how its tools are worked with'),
  signIn: z.enum(['required', 'optional']).optional().describe('required — only who signed in to the site; optional — anybody (each tool still decides)'),
  tools: z.array(z.string()).optional().describe('The tools served, by id; none — every tool the site\'s palettes offer'),
});

/**
 * How the editor's content tools are worked with — what the assistant is told when no palette that
 * serves tools of its own says it (the assistant's palette tells it all, these included).
 */
const CONTENT_RULES = `This site is built of blocks. A page is a tree of blocks: {id, reference, settings?, slot?, children}; its root carries the route and the head words (meta). PREFABS are the site's reusable parts, kept in one place and placed on many pages.

Work like the editor does: never change a live page directly. Open a draft (create_draft, or create_page for a new page), change it, and publish_page only when the person asks for it; discard_draft throws away a draft nobody needs. Read a page as an OUTLINE (read_page): a block a line with its id and settings in short; read_node gives one block whole. Texts are often REFERENCES to a translation block — the outline says where their words live, by language: changing the original-language text of a translated value drops its translations unless you write the whole by-language map in one operation.

Change a draft with edit_draft: small operations by block id — never rewrite a whole page to change a part of it (save_draft replaces a small page whole). Every edit names the seq it read; a refused edit means somebody else saved meanwhile — read again. Before writing a block's settings, read what it takes with describe_block (list_blocks names the blocks); edits answer with settingsIssues — the change is saved, fix what they name.

When a part repeats across pages, make it a prefab (create_prefab) rather than copying blocks; publish it (publish_page, kind "prefabs") before placing it. Every draft comes with a day-long preview link; share_preview makes one for up to a week. Pictures come in with upload_media_from_url (from an address) or media_upload_url (a place to PUT a file).

The site's notes are its memory across conversations (read_notes, edit_notes): keep them short and true — what the site is and for whom, what was decided and why. read_journal says what changed lately; list_resources, what the site links from outside.`;

/** the editor's content tools, by name — the rules above are theirs */
const CONTENT_TOOL_NAMES = new Set([
  'list_scopes', 'list_pages', 'read_page', 'read_node', 'list_blocks', 'describe_block', 'create_draft', 'edit_draft', 'save_draft', 'create_page', 'create_prefab',
  'publish_page', 'discard_draft', 'share_preview', 'media_upload_url', 'upload_media_from_url',
]);

/** a JSON answer of this site's own, asked as the caller — null: refused, or not JSON */
async function asked<T>(site: ISiteOfCall, path: string, init: RequestInit = {}): Promise<T | null> {
  try {
    const res = await site.fetch(path, { ...init, headers: { accept: 'application/json', ...init.headers } });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return await res.json() as T;
  } catch {
    return null;
  }
}

/**
 * The palettes that serve the site's assistants tools of their own, with where each serves them:
 * the ones whose server runs at another site (the host lists them for the site's editors —
 * capability `services`) first, then the ones the site holds as code (its catalog says the parts
 * they play). None for a caller the site lets see neither.
 */
async function toolPalettes(site: ISiteOfCall): Promise<{ brand: string; route: string }[]> {
  const info = await asked<{ capabilities?: unknown; disabledDistributions?: unknown }>(site, PROJECT_INFO_PATH);
  const services = hostCapabilitiesOf(info?.capabilities).services;
  const disabled = Array.isArray(info?.disabledDistributions) ? info.disabledDistributions.filter((n): n is string => typeof n === 'string') : [];
  const [taken, listing] = await Promise.all([
    services ? asked<{ services?: ITakenService[] }>(site, services) : null,
    asked<{ modules?: IOfferingModule[] }>(site, '/api/server-action/'),
  ]);
  const takenServices = Array.isArray(taken?.services) ? taken.services : [];
  // the catalog is the editor's own content module's to read
  const content = (listing?.modules ?? []).find(({ module, actions }) => moduleParts(module).name === 'content' && actions.some((action) => action.name === 'paletteRoles'));
  const catalog = content
    ? await asked<{ ok?: boolean; palettes?: { palette: string; version: string; workbench: IRolePalette['workbench'] }[] }>(site, serverActionRoute(content.module, 'paletteRoles'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    : null;
  const held = catalog?.ok && Array.isArray(catalog.palettes) ? heldRolePalettes(catalog.palettes, disabled, takenServices) : [];
  return roleRoutesOf([...takenServices, ...held], 'tools');
}

/**
 * The tools palettes serve of their own (each by its `tools` action), found out the first time they
 * are needed. `only` — the tools served, by id (`<palette>/<name>`).
 */
function paletteTools(site: ISiteOfCall, only: readonly string[] | null): IMcpServer {
  const origin = site.origin;
  const callback: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    return site.fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: request.signal });
  };
  let found: Promise<IMcpServer> | null = null;
  const server = (): Promise<IMcpServer> => (found ??= toolPalettes(site)
    .catch(() => [])
    .then((palettes) => joinedMcpServers('palettes', palettes.map(({ brand, route }) => {
      const prefix = paletteToolIdOf(brand, '');
      const named = only ? new Set(only.flatMap((id) => (id.startsWith(prefix) ? [id.slice(prefix.length)] : []))) : null;
      return actionMcpTools(`${origin}${route}`, { name: brand, fetch: callback, only: named });
    }))));
  return {
    name: 'palettes',
    async instructions() {
      const { instructions } = await server();
      return typeof instructions === 'function' ? instructions() : instructions;
    },
    tools: async () => (await server()).tools(),
    call: async (name, args) => (await server()).call(name, args),
  };
}

@DiServerEndpoint('mcp', {
  title: 'Connector for assistants (MCP)',
  description: 'Claude and other assistants connect here and use the tools of the site\'s palettes as the person who signed in',
  route: '/mcp',
  settings: settingsSchema,
})
class McpEndpoint extends ServerEndpoint {
  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
  }

  authorize() {
    return true; // who may do what is each tool's own `authorize`; who must sign in, the address's setting
  }

  async handle({ request, caller, endpoint }: IServerEndpointCall) {
    const settings = endpoint.settings as IMcpSettings;
    if (!caller && settings.signIn !== 'optional') return signInFirst(request);
    const only = settings.tools ?? null;
    const name = settings.title?.trim() || new URL(request.url).hostname;
    const actions = siteActionTools(this.site, { name, only });
    const palettes = paletteTools(this.site, only);
    // the content tools' rules, where the editor's content tools are served and no palette serving
    // tools of its own tells them (the assistant's palette tells them all, these included)
    const rules: IMcpServer = {
      name: 'rules',
      async instructions() {
        const [own, theirs] = await Promise.all([actions.tools(), palettes.tools()]);
        return !theirs.length && own.some((tool) => CONTENT_TOOL_NAMES.has(tool.name)) ? CONTENT_RULES : undefined;
      },
      tools: () => Promise.resolve([]),
      call: (tool) => Promise.resolve(textResult(`no tool ${tool} here`, true)),
    };
    // the site's actions first: a tool a palette serves under the same name is the action's here
    return serveMcp(request, joinedMcpServers(name, [actions, palettes, rules], settings.instructions?.trim() || undefined));
  }
}

export default defineServerSide({ services: [McpEndpoint] });
