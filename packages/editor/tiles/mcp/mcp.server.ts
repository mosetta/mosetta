// A CONNECTOR FOR ASSISTANTS (MCP): an ordinary handler of a site's address. An assistant that
// signed in to the site (its own OAuth — the host's) lists the tools the site's palettes offer and
// calls them; each call is an ordinary `fetch` of the action with the assistant's own key, so the
// action answers as it would answer the person. Beside them, the HOST's own tools for the site,
// where the host declares some (capability `tools`: previews, pictures of pages, media, the site's
// code and notes) — asked of the host the same way, with the same key. What an address of it sets:
// the name the assistant shows it by, what the assistant is told, whether it lets in callers nobody
// signed in for, and which of the tools it serves (none named — all of them).
import { hostCapabilitiesOf, PROJECT_INFO_PATH } from '@mosetta/content/host';
import { siteOfRequest } from '@mosetta/server-action/core';
import { DiServerEndpoint, defineServerSide, ServerEndpoint } from '@mosetta/server-action/server';
import type { IServerEndpointCall } from '@mosetta/server-action/server';
import { HOST_TOOL_PREFIX, joinedMcpServers, remoteMcpTools, serveMcp, signInFirst, siteActionTools, textResult } from '@mosetta/server-action/mcp';
import type { IMcpServer } from '@mosetta/server-action/mcp';
import type { z as Z } from 'zod';
import type { IMcpSettings } from './mcpCommon';

const settingsSchema = (z: typeof Z) => z.object({
  title: z.string().max(80).optional().describe('The name the assistant shows the connector by — the site\'s address when empty'),
  instructions: z.string().max(4000).optional().describe('What the assistant is told about the site, besides how its tools are worked with'),
  signIn: z.enum(['required', 'optional']).optional().describe('required — only who signed in to the site; optional — anybody (each tool still decides)'),
  tools: z.array(z.string()).optional().describe('The tools served, by id; none — every tool of the site\'s palettes and of its host'),
});

/**
 * How the editor's content tools are worked with — what the assistant is told when the host says
 * nothing of its own (a host with tools of its own tells it all, these included).
 */
const CONTENT_RULES = `This site is built of blocks. A page is a tree of blocks: {id, reference, settings?, slot?, children}; its root carries the route and the head words (meta). PREFABS are the site's reusable parts, kept in one place and placed on many pages.

Work like the editor does: never change a live page directly. Open a draft (create_draft, or create_page for a new page), change it, and publish_page only when the person asks for it; discard_draft throws away a draft nobody needs. Read a page as an OUTLINE (read_page): a block a line with its id and settings in short; read_node gives one block whole. Texts are often REFERENCES to a translation block — the outline says where their words live, by language: changing the original-language text of a translated value drops its translations unless you write the whole by-language map in one operation.

Change a draft with edit_draft: small operations by block id — never rewrite a whole page to change a part of it (save_draft replaces a small page whole). Every edit names the seq it read; a refused edit means somebody else saved meanwhile — read again. Before writing a block's settings, read what it takes with describe_block (list_blocks names the blocks); edits answer with settingsIssues — the change is saved, fix what they name.

When a part repeats across pages, make it a prefab (create_prefab) rather than copying blocks; publish it (publish_page, kind "prefabs") before placing it. Every draft comes with a day-long preview link; share_preview makes one for up to a week. Pictures come in with upload_media_from_url (from an address) or media_upload_url (a place to PUT a file).

The site's notes are its memory across conversations (read_notes, edit_notes): keep them short and true — what the site is and for whom, what was decided and why. read_journal says what changed lately; list_resources, what the site links from outside.`;

/** the editor's content tools, by name — the rules above are theirs */
const CONTENT_TOOL_NAMES = new Set([
  'list_pages', 'read_page', 'read_node', 'list_blocks', 'describe_block', 'create_draft', 'edit_draft', 'save_draft', 'create_page', 'create_prefab',
  'publish_page', 'discard_draft', 'share_preview', 'media_upload_url', 'upload_media_from_url',
]);

/** the host's own tools for the site, where it declares them — found out the first time they are needed */
function hostTools(request: Request, only: ReadonlySet<string> | null): IMcpServer {
  const origin = new URL(request.url).origin;
  let found: Promise<IMcpServer | null> | null = null;
  const server = (): Promise<IMcpServer | null> => (found ??= fetch(`${origin}${PROJECT_INFO_PATH}`, { headers: { accept: 'application/json' } })
    .then(async (res) => {
      const path = res.ok ? hostCapabilitiesOf(((await res.json()) as { capabilities?: unknown }).capabilities).tools : undefined;
      return path ? remoteMcpTools(`${origin}${path}`, { name: 'host', authorization: siteOfRequest(request).authorization ?? request.headers.get('authorization'), only }) : null;
    })
    .catch(() => null));
  return {
    name: 'host',
    // what the host tells, where it serves any tool here
    async instructions() {
      const host = await server();
      if (!host || !(await host.tools()).length) return undefined;
      return typeof host.instructions === 'function' ? host.instructions() : host.instructions;
    },
    tools: async () => (await server())?.tools() ?? [],
    async call(name, args) {
      const host = await server();
      return host ? host.call(name, args) : textResult(`no tool ${name} here`, true);
    },
  };
}

@DiServerEndpoint('mcp', {
  title: 'Connector for assistants (MCP)',
  description: 'Claude and other assistants connect here and use the tools of the site\'s palettes and of its host as the person who signed in',
  route: '/mcp',
  settings: settingsSchema,
})
class McpEndpoint extends ServerEndpoint {
  authorize() {
    return true; // who may do what is each tool's own `authorize`; who must sign in, the address's setting
  }

  async handle({ request, caller, endpoint }: IServerEndpointCall) {
    const settings = endpoint.settings as IMcpSettings;
    if (!caller && settings.signIn !== 'optional') return signInFirst(request);
    const only = settings.tools ?? null;
    const hostOnly = only ? new Set(only.filter((id) => id.startsWith(HOST_TOOL_PREFIX)).map((id) => id.slice(HOST_TOOL_PREFIX.length))) : null;
    const name = settings.title?.trim() || new URL(request.url).hostname;
    const actions = siteActionTools(request, { name, only });
    const host = hostTools(request, hostOnly);
    // the content tools' rules, where the editor's content tools are served and the host tells none
    // of its own (a host with tools tells them all, these included)
    const rules: IMcpServer = {
      name: 'rules',
      async instructions() {
        const [own, hosts] = await Promise.all([actions.tools(), host.tools()]);
        return !hosts.length && own.some((tool) => CONTENT_TOOL_NAMES.has(tool.name)) ? CONTENT_RULES : undefined;
      },
      tools: () => Promise.resolve([]),
      call: (tool) => Promise.resolve(textResult(`no tool ${tool} here`, true)),
    };
    // the palettes' tools first: a tool the host serves under the same name is the palette's here
    return serveMcp(request, joinedMcpServers(name, [actions, host, rules], settings.instructions?.trim() || undefined));
  }
}

export default defineServerSide({ services: [McpEndpoint] });
