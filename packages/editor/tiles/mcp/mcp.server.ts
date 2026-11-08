// A CONNECTOR FOR ASSISTANTS (MCP): an ordinary handler of a site's address. An assistant that
// signed in to the site (its own OAuth — the host's) lists the tools the site's palettes offer and
// calls them; each call is an ordinary `fetch` of the action with the assistant's own key, so the
// action answers as it would answer the person. What an address of it sets: the name the assistant
// shows it by, what the assistant is told, whether it lets in callers nobody signed in for, and
// which of the offered tools it serves (none named — all of them).
import { DiServerEndpoint, defineServerSide, ServerEndpoint } from '@mosetta/server-action/server';
import type { IServerEndpointCall } from '@mosetta/server-action/server';
import { serveMcp, signInFirst, siteActionTools } from '@mosetta/server-action/mcp';
import type { z as Z } from 'zod';
import type { IMcpSettings } from './mcpCommon';

const settingsSchema = (z: typeof Z) => z.object({
  title: z.string().max(80).optional().describe('The name the assistant shows the connector by — the site\'s address when empty'),
  instructions: z.string().max(4000).optional().describe('What the assistant is told about the site and its tools'),
  signIn: z.enum(['required', 'optional']).optional().describe('required — only who signed in to the site; optional — anybody (each tool still decides)'),
  tools: z.array(z.string()).optional().describe('The tools served, by id; none — every tool the site\'s palettes offer'),
});

@DiServerEndpoint('mcp', {
  title: 'Connector for assistants (MCP)',
  description: 'Claude and other assistants connect here and use the tools of the site\'s palettes as the person who signed in',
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
    return serveMcp(request, siteActionTools(request, {
      name: settings.title?.trim() || new URL(request.url).hostname,
      ...(settings.instructions?.trim() ? { instructions: settings.instructions.trim() } : {}),
      only: settings.tools ?? null,
    }));
  }
}

export default defineServerSide({ services: [McpEndpoint] });
