// A site's MCP endpoint discovers and calls tools through its invocation's SITE_TOKEN.
// The trusted host retains credentials and bounds each callback; actions retain their own
// authorization checks. Endpoint settings choose the advertised name, tools and sign-in policy.
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { DiInject, DiServerEndpoint, defineServerSide, ServerEndpoint, SITE_TOKEN } from '@mosetta/server-action/server';
import type { IServerEndpointCall } from '@mosetta/server-action/server';
import { JoinedMcpServer, McpRpcDispatcher, signInFirst, SiteActionToolsServer } from '@mosetta/server-action/mcp';
import type { z as Z } from 'zod';
import type { IMcpSettings } from './mcpCommon';
import { McpSiteToolBridge } from './mcpSiteBridge';

const settingsSchema = (z: typeof Z) => z.object({
  title: z.string().max(80).optional().describe('The name the assistant shows the connector by — the site\'s address when empty'),
  instructions: z.string().max(4000).optional().describe('What the assistant is told about the site, besides how its tools are worked with'),
  signIn: z.enum(['required', 'optional']).optional().describe('required — only who signed in to the site; optional — anybody (each tool still decides)'),
  tools: z.array(z.string()).optional().describe('The tools served, by id; none — every tool the site\'s palettes offer'),
});

/** @action-case editor.mcp.endpoint [auth,validation,happy,error,e2e] — Serve MCP JSON-RPC requests for site actions, palettes, and rules */
@DiServerEndpoint('mcp', {
  title: 'Connector for assistants (MCP)',
  description: 'Claude and other assistants connect here and use the tools of the site\'s palettes as the person who signed in',
  route: '/mcp',
  settings: settingsSchema,
})
class McpEndpoint extends ServerEndpoint {
  private readonly bridge: McpSiteToolBridge;

  constructor(@DiInject(SITE_TOKEN) private readonly site: ISiteOfCall) {
    super();
    this.bridge = new McpSiteToolBridge(site);
  }

  authorize(): boolean {
    return true; // who may do what is each tool's own `authorize`; who must sign in, the address's setting
  }

  async handle({ request, caller, endpoint }: IServerEndpointCall): Promise<Response> {
    const settings = endpoint.settings as IMcpSettings;
    if (!caller && settings.signIn !== 'optional') return signInFirst(request);
    const only = settings.tools ?? null;
    const name = settings.title?.trim() || new URL(request.url).hostname;
    let denied = false;
    const actions = new SiteActionToolsServer({
      ...this.site,
      fetch: async (path, init) => {
        const response = await this.site.fetch(path === '/api/server-action/' ? '/api/server-action/?mcp=1' : path, init);
        if (response.status === 403) denied = true;
        return response;
      },
    }, { name, only });
    const palettes = this.bridge.paletteTools(only);
    const rules = this.bridge.contentRulesServer(actions, palettes);
    // the site's actions first: a tool a palette serves under the same name is the action's here
    const response = await McpRpcDispatcher.serve(request, new JoinedMcpServer(name, [actions, palettes, rules], settings.instructions?.trim() || undefined));
    if (response.status !== 200) return response;
    const reply = await response.json() as { error?: { code?: number } };
    // A disconnected or revoked action is indistinguishable from an unavailable name.
    const unavailable = reply.error?.code === -32602;
    return Response.json(reply, { status: denied || unavailable ? 403 : 200, headers: response.headers });
  }
}

export default defineServerSide({ services: [McpEndpoint] });
