import { IdentityError } from '@mosetta/identity';
import { serverActionRoute, ServerActionStreamReader } from '@mosetta/server-action/core';
import { toolsOfOffers } from '@mosetta/server-action/mcp';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import type { ISiteReach } from './mcpSiteModels';
import { McpToolArgs } from './mcpToolSchemas';

async function readEvents(response: Response): Promise<unknown[]> {
  if (!response.body) throw new McpToolError('Missing action stream');
  const events: unknown[] = [];
  let size = 0;
  const end = await ServerActionStreamReader.read(response.body, (event) => {
    size += JSON.stringify(event).length;
    if (events.length >= 1000 || size > 1_000_000) throw new McpToolError('Action stream exceeds the MCP result limit');
    events.push(event);
  });
  if (end.error || end.stopped) throw new McpToolError(end.error?.message ?? 'Action stream interrupted');
  return events;
}

/** One request's catalog. The project's host resolves grants again when the action is invoked. */
export class McpPaletteToolset {
  private readonly catalogs = new Map<string, Promise<readonly IMcpTool[]>>();

  private selected?: Promise<string | null>;

  constructor(
    private readonly reach: Pick<ISiteReach, 'fetch' | 'projectsDomain'> & Partial<Pick<ISiteReach, 'sitesOf'>>,
    private readonly caller?: { readonly id: string },
    private readonly scheme: 'https' | 'http' = 'https',
  ) {}

  /** A pass for a single project needs no selector. Never aggregate different projects' catalogs. */
  singleSite(): Promise<string | null> {
    if (!this.caller || !this.reach.sitesOf) return Promise.resolve(null);
    return this.selected ??= this.reach.sitesOf(this.caller).then((memberships) => {
      const active = memberships.filter(({ project }) => project.mode === 'shared' && project.status === 'active');
      return active.length === 1 ? active[0].project.subdomain : null;
    });
  }

  static async invoke(response: Response, stream = false): Promise<unknown> {
    if (response.status === 403) throw new IdentityError('FORBIDDEN');
    if (response.ok && stream) return readEvents(response);
    const text = await response.text();
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      // fallback: actions may use a plain text serializer.
      result = text;
    }
    if (!response.ok) throw new McpToolError(`Action failed (${response.status})`, result);
    return result;
  }

  tools(site: string): Promise<readonly IMcpTool[]> {
    const held = this.catalogs.get(site);
    if (held) return held;
    const pending = this.load(site);
    this.catalogs.set(site, pending);
    return pending;
  }

  private async load(site: string): Promise<readonly IMcpTool[]> {
    const origin = `${this.scheme}://${McpToolArgs.site({ site })}.${this.reach.projectsDomain}`;
    const res = await this.reach.fetch(new Request(origin + '/api/server-action/?mcp=1', { redirect: 'manual' }));
    if (!res.ok) throw new IdentityError(res.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
    const { modules } = await res.json() as { modules: IOfferingModule[] };
    const tools: IMcpTool[] = [];
    for (const { module, actions } of modules) {
      for (const action of actions) {
        const { mcp } = action;
        if (!mcp || action.tool !== mcp.name) continue;
        const [tool] = toolsOfOffers([{ module, handlers: [], actions: [action] }]);
        tools.push({
          name: mcp.name,
          description: mcp.description,
          annotations: { readOnlyHint: mcp.readOnly === true },
          inputSchema: tool.inputSchema,
          call: async (args) => McpPaletteToolset.invoke(await this.reach.fetch(new Request(origin + serverActionRoute(module, action.name), {
            method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(tool.wrapped ? args.input : args),
          })), action.stream),
        });
      }
    }
    return tools;
  }
}
